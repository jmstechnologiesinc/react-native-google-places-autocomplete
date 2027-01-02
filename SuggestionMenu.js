import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { Divider, List, Portal, Surface } from 'react-native-paper';

// MD3's focused state layer: `onSurface` at 10 % (m3.material.io, Interaction states › State layers).
const FOCUSED_STATE_LAYER_OPACITY = 0.1;

const isWeb = () => Platform.OS === 'web';

/** The DOM id of a suggestion, for the input's `aria-activedescendant`. */
export const optionIdOf = (listId, index) => `${listId}-option-${index}`;

// The pointer never takes the focus from the input it chooses for.
const keepInputFocus = (event) => event.preventDefault();

const isSamePlace = (one, other) =>
  Boolean(one) && Object.keys(other).every((key) => one[key] === other[key]);

/**
 * Where the anchor is inside the overlay, and how far down the overlay can be seen. Both are measured in the window
 * and subtracted, so no platform's own origin (Android's status bar) has to be known.
 *
 * It is measured as the overlay is laid out and resized, and again when something moves the anchor or covers the
 * window's bottom: on the web any scroll and the visual viewport (a phone's keyboard), on a phone the keyboard.
 *
 * `isAnchorSeen`: on the web the page scrolls under the open menu, and the anchor with it, behind a header or out of
 * the window (a phone's scroll closes the menu first).
 */
const useAnchorPlace = (anchorRef, rows) => {
  const overlayRef = useRef(null);
  const [place, setPlace] = useState(null);
  const [isAnchorSeen, setIsAnchorSeen] = useState(true);

  const measure = useCallback(() => {
    overlayRef.current?.measureInWindow((overlayX, overlayY, _, overlayHeight) => {
      anchorRef.current?.measureInWindow((x, y, width, height) => {
        const viewport = isWeb() && typeof window !== 'undefined' ? window.visualViewport : null;
        const keyboard = isWeb() ? null : Keyboard.metrics();
        const visibleTo = viewport ? viewport.offsetTop + viewport.height : keyboard?.screenY;
        const next = {
          left: x - overlayX,
          top: y - overlayY,
          width,
          height,
          overlayHeight,
          visibleHeight: Math.min(overlayHeight, (visibleTo ?? Infinity) - overlayY),
        };
        setPlace((current) => (isSamePlace(current, next) ? current : next));
      });
    });
  }, [anchorRef]);

  useEffect(measure, [measure, rows]);

  useEffect(() => {
    if (!isWeb()) {
      const subscriptions = ['keyboardDidShow', 'keyboardDidHide'].map((name) =>
        Keyboard.addListener(name, measure),
      );
      return () => subscriptions.forEach((subscription) => subscription.remove());
    }
    if (typeof document === 'undefined') return undefined;
    window.addEventListener('scroll', measure, true);
    window.visualViewport?.addEventListener('resize', measure);
    const observer = new IntersectionObserver((entries) =>
      setIsAnchorSeen(entries[entries.length - 1].isIntersecting),
    );
    observer.observe(anchorRef.current);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.visualViewport?.removeEventListener('resize', measure);
      observer.disconnect();
    };
  }, [anchorRef, measure]);

  return { overlayRef, place, isAnchorSeen, measure };
};

/**
 * Closes the menu from outside it, the field left alone: a press anywhere else and, on Android, the back button.
 * On the web the press also does what it was for; a phone's is taken by `OutsidePress`.
 */
const useDismiss = ({ anchorRef, overlayRef, onDismiss }) => {
  useEffect(() => {
    if (Platform.OS === 'android') {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        onDismiss();
        return true;
      });
      return () => subscription.remove();
    }
    if (!isWeb() || typeof document === 'undefined') return undefined;
    const onPointerDown = ({ target }) => {
      if (anchorRef.current?.contains(target) || overlayRef.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchorRef, overlayRef, onDismiss]);
};

// Above and below the field, never over it: its text and its icons stay within reach. A scroll starts with a press,
// so the menu never stays behind its field.
const OutsidePress = ({ place, onDismiss }) =>
  [
    { top: 0, height: Math.max(0, place.top) },
    { top: place.top + place.height, bottom: 0 },
  ].map((area, index) => (
    <Pressable
      key={index}
      accessible={false}
      importantForAccessibility='no-hide-descendants'
      onPressIn={onDismiss}
      style={[styles.outside, area]}
    />
  ));

/**
 * The suggestions of a text field as MD3's menu of it, «also known as a combo box or autocomplete» (m3.material.io,
 * Menus › Guidelines › Searching and filtering): in front of the page, as wide as the field, under it or, where they
 * do not fit, above it («it should automatically reposition»), and scrolling in what is left of the window.
 *
 * It is no modal: the input keeps the focus and the typing. On the web it is the listbox of the input's combobox
 * (WAI-ARIA APG, Combobox), whose active row the input names; on a phone its rows are buttons, and that it has come
 * is said (Android's live region; iOS, which has none, is told the first suggestion).
 *
 * `footer` stays in sight under the rows: whose the suggestions are.
 */
const SuggestionMenu = ({
  anchorRef,
  listId,
  label,
  rows,
  activeIndex,
  titleOf,
  iconOf,
  trailingIconOf,
  keyExtractor,
  keyboardShouldPersistTaps,
  onSelect,
  onDismiss,
  footer,
  theme,
}) => {
  const { overlayRef, place, isAnchorSeen, measure } = useAnchorPlace(anchorRef, rows);
  const [rowsHeight, setRowsHeight] = useState(0);
  const [footerHeight, setFooterHeight] = useState(0);
  useDismiss({ anchorRef, overlayRef, onDismiss });

  const firstTitle = titleOf(rows[0]);
  useEffect(() => {
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(firstTitle);
  }, [firstTitle]);

  useEffect(() => {
    if (!isWeb() || typeof document === 'undefined' || activeIndex < 0) return;
    document.getElementById(optionIdOf(listId, activeIndex))?.scrollIntoView({ block: 'nearest' });
  }, [listId, activeIndex]);

  // Off the window's edge by the same space the field keeps around itself.
  const edge = theme.spacing.x2;
  const above = place ? place.top - edge : 0;
  const below = place ? place.visibleHeight - place.top - place.height - edge : 0;
  const isBelow = rowsHeight + footerHeight <= below || below >= above;
  const placement = place && {
    left: place.left,
    width: place.width,
    ...(isBelow ? { top: place.top + place.height } : { bottom: place.overlayHeight - place.top }),
  };

  return (
    <Portal>
      <View
        ref={overlayRef}
        collapsable={false}
        onLayout={measure}
        pointerEvents='box-none'
        style={StyleSheet.absoluteFill}
      >
        {place && !isWeb() ? <OutsidePress place={place} onDismiss={onDismiss} /> : null}
        <View
          accessibilityLiveRegion={Platform.OS === 'android' ? 'polite' : undefined}
          onMouseDown={keepInputFocus}
          // Not there until it has its place and its side, nor while its field is out of sight.
          style={[styles.menu, placement, place && rowsHeight && isAnchorSeen ? null : styles.unseen]}
        >
          <Surface elevation={2} style={{ borderRadius: theme.roundness }}>
            <View
              style={[
                styles.content,
                { borderRadius: theme.roundness },
                place && { maxHeight: Math.max(0, isBelow ? below : above) },
              ]}
            >
              <FlatList
                nativeID={listId}
                {...(isWeb() && { role: 'listbox', 'aria-label': label })}
                data={rows}
                extraData={activeIndex}
                keyExtractor={keyExtractor}
                keyboardShouldPersistTaps={keyboardShouldPersistTaps}
                onContentSizeChange={(_, height) => setRowsHeight(height)}
                contentContainerStyle={{ paddingVertical: theme.spacing.x2 }}
                ItemSeparatorComponent={Divider}
                renderItem={({ item, index }) => (
                  <View>
                    {index === activeIndex ? (
                      <View style={[styles.active, { backgroundColor: theme.colors.onSurface }]} />
                    ) : null}
                    <List.Item
                      title={titleOf(item)}
                      titleNumberOfLines={2}
                      left={(iconProps) => <List.Icon {...iconProps} icon={iconOf(item)} />}
                      right={
                        trailingIconOf(item)
                          ? (iconProps) => <List.Icon {...iconProps} icon={trailingIconOf(item)} />
                          : undefined
                      }
                      onPress={() => onSelect(item)}
                      {...(isWeb()
                        ? {
                            nativeID: optionIdOf(listId, index),
                            role: 'option',
                            'aria-selected': index === activeIndex,
                            tabIndex: -1,
                          }
                        : { accessibilityRole: 'button' })}
                    />
                  </View>
                )}
              />
              <View onLayout={({ nativeEvent }) => setFooterHeight(nativeEvent.layout.height)}>{footer}</View>
            </View>
          </Surface>
        </View>
      </View>
    </Portal>
  );
};

const styles = StyleSheet.create({
  outside: {
    position: 'absolute',
    left: 0,
    right: 0,
  },
  menu: {
    position: 'absolute',
  },
  unseen: {
    opacity: 0,
    pointerEvents: 'none',
  },
  content: {
    overflow: 'hidden',
  },
  active: {
    ...StyleSheet.absoluteFillObject,
    opacity: FOCUSED_STATE_LAYER_OPACITY,
  },
});

export default SuggestionMenu;
