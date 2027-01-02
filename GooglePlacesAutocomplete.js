/* eslint-disable react-native/no-inline-styles */
import debounce from 'lodash.debounce';
import PropTypes from 'prop-types';
import Qs from 'qs';
import React, {
  forwardRef,
  useCallback,
  useMemo,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Keyboard,
  Platform,
  ScrollView,
  View,
} from 'react-native';

import { Searchbar, List, TouchableRipple, Divider } from 'react-native-paper'

import { localized, useAppTheme } from '@jmstechnologiesinc/react-native-components'

import SuggestionMenu, { optionIdOf } from './SuggestionMenu';

const defaultStyles = {
  container: {
    flex: 1,
  },
  textInputContainer: {
    flexDirection: 'row',
  },
  textInput: {
    backgroundColor: '#FFFFFF',
    height: 44,
    borderRadius: 5,
    paddingVertical: 5,
    paddingHorizontal: 10,
    fontSize: 15,
    flex: 1,
    marginBottom: 5,
  },
  listView: {},
  loader: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    height: 20,
  },
  description: {},
  separator: {
    height: 0.5,
    backgroundColor: '#c8c7cc',
  },
  // Whose the suggestions are: Google's own logo, as it gives it, 16 to 19 dp high, with 10 dp clear around it and 5
  // under it (Places API › Policies › Google Maps attribution requirements).
  poweredContainer: {
    alignItems: 'flex-end',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 10,
  },
  powered: {
    width: 98,
    height: 18,
  },
};

// Google's 4x files under a name with no scale, drawn at the 1x size (`defaultStyles.powered`): it gives no 3x, and an
// iOS bundle leaves a 4x out, so an iPhone would stretch the 2x.
const GOOGLE_MAPS_LOGO = {
  onLight: require('./images/google_maps_logo_gray.png'),
  onDark: require('./images/google_maps_logo_white.png'),
};

// The floating list's way to the map (`showMapPicker`): an action, no place of `dataSource`.
const MAP_PICKER_ROW = Object.freeze({ id: 'map-picker' });

// Places API (New) Autocomplete: answers browsers directly (CORS), so the web
// needs no proxy, and the same request serves every platform.
// https://developers.google.com/maps/documentation/places/web-service/place-autocomplete
const PLACES_AUTOCOMPLETE_URL = 'https://places.googleapis.com/v1/places:autocomplete';
const PLACES_AUTOCOMPLETE_FIELDS = [
  'suggestions.placePrediction.placeId',
  'suggestions.placePrediction.text.text',
  'suggestions.placePrediction.structuredFormat',
  'suggestions.placePrediction.types',
].join(',');

// The legacy `components` filter (`country:us|country:do`) as the new
// `includedRegionCodes` (`['us', 'do']`).
const regionCodesOf = (components) =>
  typeof components === 'string'
    ? components
        .split('|')
        .map((part) => part.trim().match(/^country:([a-z]{2})$/i)?.[1]?.toLowerCase())
        .filter(Boolean)
    : [];

// The request body from the legacy `query` prop, which keeps its shape: `key`
// travels as a header, `components` as region codes, `language` as is.
const autocompleteBodyOf = (input, query, sessionToken) => {
  const includedRegionCodes = regionCodesOf(query?.components);
  return {
    input,
    sessionToken,
    ...(includedRegionCodes.length ? { includedRegionCodes } : {}),
    ...(query?.language ? { languageCode: query.language } : {}),
  };
};

// A suggestion in the legacy prediction's shape, so rows, `onPress` and the
// callers keep reading `description` and `place_id`.
const predictionOf = ({ placePrediction }) => ({
  description: placePrediction.text?.text ?? '',
  place_id: placePrediction.placeId,
  structured_formatting: {
    main_text: placePrediction.structuredFormat?.mainText?.text ?? '',
    secondary_text: placePrediction.structuredFormat?.secondaryText?.text ?? '',
  },
  types: placePrediction.types ?? [],
});

// One session per search, ended by a selection: Google bills the session's
// requests together.
const newSessionToken = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    return (char === 'x' ? random : (random & 0x3) | 0x8).toString(16);
  });

export const GooglePlacesAutocomplete = forwardRef((propsIn, ref) => {
  // React 19 no longer applies `defaultProps` to function components, so merge
  // the defaults manually to keep optional props (e.g. `styles`) defined.
  const props = { ...GooglePlacesAutocomplete.defaultProps, ...propsIn };

  // The requests on their way and the last results outlive a render: the host renders again on every letter (it drops
  // its place), and a list made anew each time had nothing left to abort, so an older answer arriving late took the
  // place of the newer one.
  const requestsRef = useRef([]);
  const resultsRef = useRef([]);

  const hasNavigator = () => {
    if (navigator?.geolocation) {
      return true;
    } else {
      console.warn(
        'If you are using React Native v0.60.0+ you must follow these instructions to enable currentLocation: https://git.io/Jf4AR',
      );
      return false;
    }
  };

  const buildRowsFromResults = (results) => {
    let res = [];

    if (results.length === 0 || props.predefinedPlacesAlwaysVisible === true) {
      res = [
        ...props.predefinedPlaces.filter((place) => place?.description.length),
      ];

      if (props.currentLocation === true && hasNavigator()) {
        res.unshift({
          description: props.currentLocationLabel,
          isCurrentLocation: true,
        });
      }
    }

    res = res.map((place) => ({
      ...place,
      isPredefinedPlace: true,
    }));

    return [...res, ...results];
  };

  const getRequestUrl = (requestUrl) => {
    if (requestUrl) {
      if (requestUrl.useOnPlatform === 'all') {
        return requestUrl.url;
      }
      if (requestUrl.useOnPlatform === 'web') {
        return Platform.select({
          web: requestUrl.url,
          default: 'https://maps.googleapis.com/maps/api',
        });
      }
    } else {
      return 'https://maps.googleapis.com/maps/api';
    }
  };

  const getRequestHeaders = (requestUrl) => {
    return requestUrl?.headers || {};
  };

  const setRequestHeaders = (request, headers) => {
    Object.keys(headers).map((headerKey) =>
      request.setRequestHeader(headerKey, headers[headerKey]),
    );
  };

  // The product theme (the components' `appTheme`, or the host provider's): the rows' primary colour and the spacing.
  const theme = useAppTheme();
  const [stateText, setStateText] = useState('');
  const [dataSource, setDataSource] = useState(buildRowsFromResults([]));
  const [listViewDisplayed, setListViewDisplayed] = useState(
    props.listViewDisplayed === 'auto' ? false : props.listViewDisplayed,
  );
  const [url] = useState(getRequestUrl(props.requestUrl));

  const inputRef = useRef();
  const sessionTokenRef = useRef(newSessionToken());

  // The floating list (`floatingList`): what it hangs from, its id and the row the arrow keys are on.
  const anchorRef = useRef(null);
  const listId = `places-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const [activeIndex, setActiveIndex] = useState(-1);
  const _closeList = useCallback(() => setListViewDisplayed(false), []);

  useEffect(
    () => () => _stopAsking(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  useEffect(() => {
    // Update dataSource if props.predefinedPlaces changed
    setDataSource(buildRowsFromResults([]));
  }, [props.predefinedPlaces]);
  useEffect(() => {
    // Other rows, or the list closed: no row is the active one.
    setActiveIndex(-1);
  }, [dataSource, listViewDisplayed]);

  useImperativeHandle(ref, () => ({
    setAddressText: (address) => {
      _showText(address);
    },
    getAddressText: () => stateText,
    blur: () => inputRef.current.blur(),
    focus: () => inputRef.current.focus(),
    isFocused: () => inputRef.current.isFocused(),
    clear: () => inputRef.current.clear(),
    getCurrentLocation,
  }));

  const requestShouldUseWithCredentials = () =>
    url === 'https://maps.googleapis.com/maps/api';

  const _abortRequests = () => {
    requestsRef.current.forEach((request) => request.abort());
    requestsRef.current = [];
  };

  // Neither the letter still waiting to be asked nor a request on its way answers any more.
  const _stopAsking = () => {
    debounceData.cancel();
    _abortRequests();
  };

  // A text nobody typed: a place chosen, or one the host shows. It is no search, so nothing is asked and the last
  // search's suggestions go.
  const _showText = (text) => {
    _stopAsking();
    resultsRef.current = [];
    setStateText(text);
    setDataSource(buildRowsFromResults([]));
  };

  // The autocomplete (Places API (New)) answers browsers directly, so every
  // platform is supported. Place details and the nearby search still call the
  // legacy service, which a browser reaches only through `requestUrl`.
  const supportedPlatform = () => true;

  const getCurrentLocation = () => {
    let options = {
      enableHighAccuracy: false,
      timeout: 20000,
      maximumAge: 1000,
    };

    if (props.enableHighAccuracyLocation && Platform.OS === 'android') {
      options = {
        enableHighAccuracy: true,
        timeout: 20000,
      };
    }
    const getCurrentPosition =
      navigator.geolocation.getCurrentPosition ||
      navigator.geolocation.default.getCurrentPosition;

    getCurrentPosition &&
      getCurrentPosition(
        (position) => {
          if (props.nearbyPlacesAPI === 'None') {
            let currentLocation = {
              description: props.currentLocationLabel,
              geometry: {
                location: {
                  lat: position.coords.latitude,
                  lng: position.coords.longitude,
                },
              },
            };

            _disableRowLoaders();
            props.onPress(currentLocation, currentLocation);
          } else {
            _requestNearby(position.coords.latitude, position.coords.longitude);
          }
        },
        (error) => {
          _disableRowLoaders();
          console.error(error.message);
        },
        options,
      );
  };

  const _onPress = (rowData) => {
    if (rowData.isPredefinedPlace !== true && props.fetchDetails === true) {
      if (rowData.isLoading === true) {
        // already requesting
        return;
      }

      Keyboard.dismiss();

      _abortRequests();

      // display loader
      _enableRowLoader(rowData);

      // fetch details
      const request = new XMLHttpRequest();
      requestsRef.current.push(request);
      request.timeout = props.timeout;
      request.ontimeout = props.onTimeout;
      request.onreadystatechange = () => {
        if (request.readyState !== 4) return;

        if (request.status === 200) {
          const responseJSON = JSON.parse(request.responseText);

          if (responseJSON.status === 'OK') {
            // if (_isMounted === true) {
            const details = responseJSON.result;
            _disableRowLoaders();
            _closeAfterChoice();

            setStateText(_renderDescription(rowData));

            delete rowData.isLoading;
            sessionTokenRef.current = newSessionToken();
            props.onPress(rowData, details);
            // }
          } else {
            _disableRowLoaders();

            if (props.autoFillOnNotFound) {
              setStateText(_renderDescription(rowData));
              delete rowData.isLoading;
            }

            if (!props.onNotFound) {
              console.warn(
                'google places autocomplete: ' + responseJSON.status,
              );
            } else {
              props.onNotFound(responseJSON);
            }
          }
        } else {
          _disableRowLoaders();

          if (!props.onFail) {
            console.warn(
              'google places autocomplete: request could not be completed or has been aborted',
            );
          } else {
            props.onFail('request could not be completed or has been aborted');
          }
        }
      };

      request.open(
        'GET',
        `${url}/place/details/json?` +
        Qs.stringify({
          key: props.query.key,
          placeid: rowData.place_id,
          language: props.query.language,
          ...props.GooglePlacesDetailsQuery,
        }),
      );

      request.withCredentials = requestShouldUseWithCredentials();
      setRequestHeaders(request, getRequestHeaders(props.requestUrl));

      request.send();
    } else if (rowData.isCurrentLocation === true) {
      // display loader
      _enableRowLoader(rowData);

      setStateText(_renderDescription(rowData));

      delete rowData.isLoading;
      getCurrentLocation();
    } else {
      _showText(_renderDescription(rowData));

      _closeAfterChoice();
      delete rowData.isLoading;
      let predefinedPlace = _getPredefinedPlace(rowData);

      // sending predefinedPlace as details for predefined places
      sessionTokenRef.current = newSessionToken();
      props.onPress(predefinedPlace, predefinedPlace);
    }
  };

  const _enableRowLoader = (rowData) => {
    let rows = buildRowsFromResults(resultsRef.current);
    for (let i = 0; i < rows.length; i++) {
      if (
        rows[i].place_id === rowData.place_id ||
        (rows[i].isCurrentLocation === true &&
          rowData.isCurrentLocation === true)
      ) {
        rows[i].isLoading = true;
        setDataSource(rows);
        break;
      }
    }
  };

  const _disableRowLoaders = () => {
    // if (_isMounted === true) {
    for (let i = 0; i < resultsRef.current.length; i++) {
      if (resultsRef.current[i].isLoading === true) {
        resultsRef.current[i].isLoading = false;
      }
    }

    setDataSource(buildRowsFromResults(resultsRef.current));
    // }
  };

  const _getPredefinedPlace = (rowData) => {
    if (rowData.isPredefinedPlace !== true) {
      return rowData;
    }

    for (let i = 0; i < props.predefinedPlaces.length; i++) {
      if (props.predefinedPlaces[i].description === rowData.description) {
        return props.predefinedPlaces[i];
      }
    }

    return rowData;
  };

  const _filterResultsByTypes = (unfilteredResults, types) => {
    if (types.length === 0) return unfilteredResults;

    const results = [];
    for (let i = 0; i < unfilteredResults.length; i++) {
      let found = false;

      for (let j = 0; j < types.length; j++) {
        if (unfilteredResults[i].types.indexOf(types[j]) !== -1) {
          found = true;
          break;
        }
      }

      if (found === true) {
        results.push(unfilteredResults[i]);
      }
    }
    return results;
  };

  const _requestNearby = (latitude, longitude) => {
    _abortRequests();

    if (
      latitude !== undefined &&
      longitude !== undefined &&
      latitude !== null &&
      longitude !== null
    ) {
      const request = new XMLHttpRequest();
      requestsRef.current.push(request);
      request.timeout = props.timeout;
      request.ontimeout = props.onTimeout;
      request.onreadystatechange = () => {
        if (request.readyState !== 4) {
          return;
        }

        if (request.status === 200) {
          const responseJSON = JSON.parse(request.responseText);

          _disableRowLoaders();

          if (typeof responseJSON.results !== 'undefined') {
            // if (_isMounted === true) {
            var results = [];
            if (props.nearbyPlacesAPI === 'GoogleReverseGeocoding') {
              results = _filterResultsByTypes(
                responseJSON.results,
                props.filterReverseGeocodingByTypes,
              );
            } else {
              results = responseJSON.results;
            }

            setDataSource(buildRowsFromResults(results));
            // }
          }
          if (typeof responseJSON.error_message !== 'undefined') {
            if (!props.onFail)
              console.warn(
                'google places autocomplete: ' + responseJSON.error_message,
              );
            else {
              props.onFail(responseJSON.error_message);
            }
          }
        } else {
          // console.warn("google places autocomplete: request could not be completed or has been aborted");
        }
      };

      let requestUrl = '';
      if (props.nearbyPlacesAPI === 'GoogleReverseGeocoding') {
        // your key must be allowed to use Google Maps Geocoding API
        requestUrl =
          `${url}/geocode/json?` +
          Qs.stringify({
            latlng: latitude + ',' + longitude,
            key: props.query.key,
            ...props.GoogleReverseGeocodingQuery,
          });
      } else {
        requestUrl =
          `${url}/place/nearbysearch/json?` +
          Qs.stringify({
            location: latitude + ',' + longitude,
            key: props.query.key,
            ...props.GooglePlacesSearchQuery,
          });
      }

      request.open('GET', requestUrl);

      request.withCredentials = requestShouldUseWithCredentials();
      setRequestHeaders(request, getRequestHeaders(props.requestUrl));

      request.send();
    } else {
      resultsRef.current = [];
      setDataSource(buildRowsFromResults([]));
    }
  };

  const _request = (text) => {
    _abortRequests();
    if (supportedPlatform() && text && text.length >= props.minLength) {
      const request = new XMLHttpRequest();
      requestsRef.current.push(request);
      request.timeout = props.timeout;
      request.ontimeout = props.onTimeout;
      request.onreadystatechange = () => {
        if (request.readyState !== 4) {
          return;
        }

        let responseJSON = {};
        try {
          responseJSON = JSON.parse(request.responseText || '{}');
        } catch (error) {
          // Not JSON (a proxy or network page): reported below by its status.
        }
        if (request.status === 200) {
          // if (_isMounted === true) {
          const predictions = (responseJSON.suggestions || [])
            .filter((suggestion) => suggestion.placePrediction)
            .map(predictionOf);
          const results =
            props.nearbyPlacesAPI === 'GoogleReverseGeocoding'
              ? _filterResultsByTypes(predictions, props.filterReverseGeocodingByTypes)
              : predictions;

          resultsRef.current = results;
          setDataSource(buildRowsFromResults(results));
          // }
        } else if (request.status !== 0) {
          // Status 0: aborted by a newer keystroke.
          const message = responseJSON.error?.message ?? `HTTP ${request.status}`;
          if (!props.onFail) {
            console.warn('google places autocomplete: ' + message);
          } else {
            props.onFail(message);
          }
        }
      };

      if (props.preProcess) {
        setStateText(props.preProcess(text));
      }

      request.open('POST', PLACES_AUTOCOMPLETE_URL);
      setRequestHeaders(request, {
        ...getRequestHeaders(props.requestUrl),
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': props.query.key,
        'X-Goog-FieldMask': PLACES_AUTOCOMPLETE_FIELDS,
      });

      request.send(JSON.stringify(autocompleteBodyOf(text, props.query, sessionTokenRef.current)));
    } else {
      resultsRef.current = [];
      setDataSource(buildRowsFromResults([]));
    }
  };

  // One debounced function for the input's whole life, asking with the last render's props: one made anew with every
  // `query` (an object the host writes in its render) left the earlier ones waiting on their own.
  const requestRef = useRef(_request);
  requestRef.current = _request;
  const debounceData = useMemo(
    () => debounce((text) => requestRef.current(text), props.debounce),
    [props.debounce],
  );

  const _handleChangeText = (text) => {
    setStateText(text);
    debounceData(text);

    const onChangeText = props?.textInputProps?.onChangeText;

    if (onChangeText) {
      onChangeText(text);
    }
  };

  const _getRowLoader = () => {
    return <ActivityIndicator animating={true} size='small' />;
  };

  const _renderRowData = (rowData, index) => {
    if (props.renderRow) {
      return props.renderRow(rowData, index);
    }


    return (
      <>
        {rowData.isPredefinedPlace ? (
          <>
            <List.Item
              title={_renderDescription(rowData)}
              titleNumberOfLines={2}
              left={(props) => <List.Icon icon="crosshairs-gps" color={theme.colors.primary} {...props}  />
              }
              onPress={() => _onPress(rowData)}
              
            />
            {props.showMapPicker ? (
              <>
                <Divider />
                <List.Item
                  title={localized("setLocationMap")}
                  titleNumberOfLines={2}
                  left={(props) => <List.Icon color={theme.colors.primary} icon="map-marker-radius-outline" {...props}  />}
                  right={(props) => <List.Icon color={theme.colors.primary} icon={"chevron-right"} {...props}  />}
                  onPress={() => props.onCallMapPicker()}
                />
              </>
            ) : null}
          </>
        ) : (
          <List.Item 
            title={_renderDescription(rowData)} titleNumberOfLines={2}
            left={(props) => <List.Icon color={theme.colors.primary} icon="map-marker-outline" {...props}  />}
            />
        )}
      </>
    );
  };
  const _renderDescription = (rowData) => {
    if (props.renderDescription) {
      return props.renderDescription(rowData);
    }

    return rowData.description || rowData.formatted_address || rowData.name;
  };

  const _renderLoader = (rowData) => {
    if (rowData.isLoading === true) {
      return (
        <View
          style={[
            props.suppressDefaultStyles ? {} : defaultStyles.loader,
            props.styles.loader,
          ]}
        >
          {_getRowLoader()}
        </View>
      );
    }

    return null;
  };

  const _renderRow = (rowData = {}, index) => {
    return (
      <ScrollView
        contentContainerStyle={
          props.isRowScrollable ? { minWidth: '100%' } : { width: '100%' }
        }
        scrollEnabled={props.isRowScrollable}
        keyboardShouldPersistTaps={props.keyboardShouldPersistTaps}
        horizontal={true}
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
      >

        <TouchableRipple style={
          props.isRowScrollable ? { minWidth: '100%' } : { width: '100%' }
        }
          onPress={() => _onPress(rowData)}
        >
          <View >
            {_renderLoader(rowData)}
            {_renderRowData(rowData, index)}
          </View>
        </TouchableRipple>
      </ScrollView>
    );
  };

  const _renderSeparator = (sectionID, rowID) => {
    if (rowID === dataSource.length - 1) {
      return null;
    }

    return (
      <View
        key={`${sectionID}-${rowID}`}
        style={[
          props.suppressDefaultStyles ? {} : defaultStyles.separator,
          props.styles.separator,
        ]}
      />
    );
  };

  const isNewFocusInAutocompleteResultList = ({
    relatedTarget,
    currentTarget,
  }) => {
    if (!relatedTarget) return false;

    var node = relatedTarget.parentNode;

    while (node) {
      if (node.id === 'result-list-id') return true;
      node = node.parentNode;
    }

    return false;
  };

  const _onBlur = (e) => {
    if (e && isNewFocusInAutocompleteResultList(e)) return;

    if (!props.keepResultsAfterBlur) {
      setListViewDisplayed(false);
    }
    inputRef?.current?.blur();
  };

  const _onFocus = () => setListViewDisplayed(true);

  // Choosing a suggestion closes the list. On the web the focus stays in the
  // field (WAI-ARIA APG Combobox): the chosen row leaves the page, and a focus
  // left on it would fall to the body. The focus opens the list (_onFocus), so
  // the list is closed after it. On a phone the field is blurred, which puts
  // the keyboard away.
  const _closeAfterChoice = () => {
    if (Platform.OS !== 'web') {
      _onBlur();
      return;
    }
    inputRef.current?.focus();
    if (!props.keepResultsAfterBlur) {
      setListViewDisplayed(false);
    }
  };

  // Typed by the person: the list opens again, the field keeping the focus
  // after a choice. A text set by the host (setAddressText) does not open it.
  const _onInputChangeText = (text) => {
    setListViewDisplayed(true);
    _handleChangeText(text);
  };

  const _renderPoweredLogo = () => {
    if (!_shouldShowPoweredLogo()) {
      return null;
    }

    return (
      <View style={[defaultStyles.poweredContainer, props.styles.poweredContainer]}>
        <Image
          accessible
          accessibilityRole='image'
          accessibilityLabel='Google Maps'
          resizeMode='contain'
          source={theme.dark ? GOOGLE_MAPS_LOGO.onDark : GOOGLE_MAPS_LOGO.onLight}
          style={[defaultStyles.powered, props.styles.powered]}
        />
      </View>
    );
  };

  const _shouldShowPoweredLogo = () => {
    if (!props.enablePoweredByContainer || dataSource.length === 0) {
      return false;
    }

    for (let i = 0; i < dataSource.length; i++) {
      let row = dataSource[i];

      if (
        !row.hasOwnProperty('isCurrentLocation') &&
        !row.hasOwnProperty('isPredefinedPlace')
      ) {
        return true;
      }
    }

    return false;
  };

  const _renderLeftButton = () => {
    if (props.renderLeftButton) {
      return props.renderLeftButton();
    }
  };

  const _renderRightButton = () => {
    if (props.renderRightButton) {
      return props.renderRightButton();
    }
  };

  // Stable keys let FlatList reuse rows instead of re-mounting every item on
  // each render (a perf anti-pattern with random keys).
  const keyGenerator = (item, index) =>
    item.place_id ?? item.id ?? `${item.description ?? 'row'}-${index}`;

  const _getFlatList = () => {
    if (
      supportedPlatform() &&
      (stateText !== '' ||
        props.predefinedPlaces.length > 0 ||
        props.currentLocation === true) &&
      listViewDisplayed === true
    ) {
      return (
        <FlatList
          nativeID='result-list-id'
          scrollEnabled={!props.disableScroll}
          style={[
            props.suppressDefaultStyles ? {} : defaultStyles.listView,
            props.styles.listView,
          ]}
          data={dataSource}
          keyExtractor={keyGenerator}
          extraData={[dataSource, props]}
          ItemSeparatorComponent={Divider}
          renderItem={({ item, index }) => _renderRow(item, index)}
          ListEmptyComponent={
            stateText.length > props.minLength && props.listEmptyComponent
          }
          ListHeaderComponent={
            props.renderHeaderComponent &&
            props.renderHeaderComponent(stateText)
          }
          ListFooterComponent={_renderPoweredLogo()}
          {...props}
        />
      );
    }

    return null;
  };

  let {
    onFocus,
    onBlur,
    onChangeText, // destructuring here stops this being set after onChangeText={_handleChangeText}
    onKeyPress,
    clearButtonMode,
    InputComp,
    ...userProps
  } = props.textInputProps;

  const isMenuOpen =
    props.floatingList && listViewDisplayed === true && dataSource.length > 0;

  // The floating list's rows: the places and, after the device's own, the way to the map, as the list in the page
  // draws them (`_renderRowData`).
  const menuRows = useMemo(
    () =>
      dataSource.flatMap((row) =>
        props.showMapPicker && row.isPredefinedPlace ? [row, MAP_PICKER_ROW] : [row],
      ),
    [dataSource, props.showMapPicker],
  );
  const _onMenuSelect = (row) => {
    if (row !== MAP_PICKER_ROW) {
      _onPress(row);
      return;
    }
    _closeList();
    props.onCallMapPicker();
  };
  const _menuIconOf = (row) => {
    if (row === MAP_PICKER_ROW) return 'map-marker-radius-outline';
    return row.isPredefinedPlace ? 'crosshairs-gps' : 'map-marker-outline';
  };

  // The keys of a combobox's input (WAI-ARIA APG, Combobox › Keyboard Interaction): the arrows go over the rows while
  // the focus stays in the input, Enter takes the active one and Escape closes the list, leaving the text. Only the
  // web reports these keys.
  const _onComboboxKeyPress = (event) => {
    onKeyPress?.(event);
    const { key, isComposing } = event.nativeEvent;
    if (isComposing) return;

    const step = { ArrowDown: 1, ArrowUp: -1 }[key];
    if (step && menuRows.length > 0) {
      event.preventDefault();
      if (!isMenuOpen) {
        setListViewDisplayed(true);
        return;
      }
      const from = activeIndex < 0 && step < 0 ? 0 : activeIndex;
      setActiveIndex((from + step + menuRows.length) % menuRows.length);
    } else if (key === 'Enter' && isMenuOpen && activeIndex >= 0) {
      event.preventDefault();
      _onMenuSelect(menuRows[activeIndex]);
    } else if (key === 'Escape' && isMenuOpen) {
      event.preventDefault();
      _closeList();
    }
  };

  const comboboxProps = props.floatingList
    ? {
        onKeyPress: _onComboboxKeyPress,
        'aria-expanded': isMenuOpen,
        ...(Platform.OS === 'web' && {
          role: 'combobox',
          'aria-autocomplete': 'list',
          'aria-controls': isMenuOpen ? listId : undefined,
          'aria-activedescendant':
            isMenuOpen && activeIndex >= 0 ? optionIdOf(listId, activeIndex) : undefined,
        }),
      }
    : { onKeyPress };

  // The host's own input (`textInputProps.InputComp`), or Paper's search bar with what only it takes.
  const Input = InputComp || Searchbar;
  const searchbarProps = InputComp
    ? null
    : {
        icon: props.icon,
        inputStyle: { textAlign: 'auto' },
        onClearIconPress: props.onClear,
      };

  // The space is between the search bar and its suggestions, so it is there only with them (MD3, styles/spacing: gaps
  // on the parent container); around the whole input it is the host's.
  return (
    <View pointerEvents='box-none' style={{ gap: theme.spacing.x2 }}>
      {!props.textInputHide && (
        <View
          ref={anchorRef}
          collapsable={false}
          // On a phone, a scroll that starts on the field itself takes it away from its list.
          onTouchMove={isMenuOpen && Platform.OS !== 'web' ? _closeList : undefined}
        >
          {_renderLeftButton()}
          <Input
            ref={inputRef}
            value={stateText}
            {...searchbarProps}
            placeholder={props.placeholder}
            onFocus={
              onFocus
                ? () => {
                  _onFocus();
                  onFocus();
                }
                : _onFocus
            }
            onBlur={
              onBlur
                ? (e) => {
                  _onBlur(e);
                  onBlur();
                }
                : _onBlur
            }
            onChangeText={_onInputChangeText}
            {...comboboxProps}
            {...userProps}
          />
          {_renderRightButton()}
        </View>
      )}
      {props.floatingList ? null : _getFlatList()}
      {isMenuOpen ? (
        <SuggestionMenu
          anchorRef={anchorRef}
          listId={listId}
          label={userProps.accessibilityLabel ?? userProps.label}
          rows={menuRows}
          activeIndex={activeIndex}
          titleOf={(row) => (row === MAP_PICKER_ROW ? localized('setLocationMap') : _renderDescription(row))}
          iconOf={_menuIconOf}
          // It opens another screen, and says so as in the list in the page.
          trailingIconOf={(row) => (row === MAP_PICKER_ROW ? 'chevron-right' : null)}
          keyExtractor={keyGenerator}
          keyboardShouldPersistTaps={props.keyboardShouldPersistTaps}
          onSelect={_onMenuSelect}
          onDismiss={_closeList}
          footer={_renderPoweredLogo()}
          theme={theme}
        />
      ) : null}
      {props.children}
    </View>
  );
});

GooglePlacesAutocomplete.propTypes = {
  showMapPicker: PropTypes.bool,
  icon: PropTypes.string,
  onCallMapPicker: PropTypes.func,
  autoFillOnNotFound: PropTypes.bool,
  currentLocation: PropTypes.bool,
  currentLocationLabel: PropTypes.string,
  debounce: PropTypes.number,
  disableScroll: PropTypes.bool,
  enableHighAccuracyLocation: PropTypes.bool,
  enablePoweredByContainer: PropTypes.bool,
  fetchDetails: PropTypes.bool,
  filterReverseGeocodingByTypes: PropTypes.array,
  floatingList: PropTypes.bool,
  GooglePlacesDetailsQuery: PropTypes.object,
  GooglePlacesSearchQuery: PropTypes.object,
  GoogleReverseGeocodingQuery: PropTypes.object,
  isRowScrollable: PropTypes.bool,
  keyboardShouldPersistTaps: PropTypes.oneOf(['never', 'always', 'handled']),
  listEmptyComponent: PropTypes.func,
  listUnderlayColor: PropTypes.string,
  // Must write it this way: https://stackoverflow.com/a/54290946/7180620
  listViewDisplayed: PropTypes.oneOfType([
    PropTypes.bool,
    PropTypes.oneOf(['auto']),
  ]),
  keepResultsAfterBlur: PropTypes.bool,
  minLength: PropTypes.number,
  nearbyPlacesAPI: PropTypes.string,
  numberOfLines: PropTypes.number,
  onFail: PropTypes.func,
  onNotFound: PropTypes.func,
  onPress: PropTypes.func,
  onClear: PropTypes.func,
  onTimeout: PropTypes.func,
  placeholder: PropTypes.string,
  predefinedPlaces: PropTypes.array,
  predefinedPlacesAlwaysVisible: PropTypes.bool,
  preProcess: PropTypes.func,
  query: PropTypes.object,
  renderDescription: PropTypes.func,
  renderHeaderComponent: PropTypes.func,
  renderLeftButton: PropTypes.func,
  renderRightButton: PropTypes.func,
  renderRow: PropTypes.func,
  requestUrl: PropTypes.shape({
    url: PropTypes.string,
    useOnPlatform: PropTypes.oneOf(['web', 'all']),
    headers: PropTypes.objectOf(PropTypes.string),
  }),
  styles: PropTypes.object,
  suppressDefaultStyles: PropTypes.bool,
  textInputHide: PropTypes.bool,
  textInputProps: PropTypes.object,
  timeout: PropTypes.number,
};

GooglePlacesAutocomplete.defaultProps = {
  icon: "",
  showMapPicker: false,
  onCallMapPicker: () => { },
  autoFillOnNotFound: false,
  currentLocation: false,
  currentLocationLabel: 'Current location',
  debounce: 0,
  disableScroll: false,
  enableHighAccuracyLocation: true,
  enablePoweredByContainer: true,
  fetchDetails: false,
  filterReverseGeocodingByTypes: [],
  floatingList: false,
  GooglePlacesDetailsQuery: {},
  GooglePlacesSearchQuery: {
    rankby: 'distance',
    type: 'restaurant',
  },
  GoogleReverseGeocodingQuery: {},
  isRowScrollable: false,
  keyboardShouldPersistTaps: 'always',
  listUnderlayColor: '#c8c7cc',
  listViewDisplayed: 'auto',
  keepResultsAfterBlur: false,
  minLength: 0,
  nearbyPlacesAPI: 'GooglePlacesSearch',
  numberOfLines: 1,
  onFail: () => { },
  onNotFound: () => { },
  onPress: () => { },
  onClear: () => { },
  onTimeout: () => console.warn('google places autocomplete: request timeout'),
  placeholder: '',
  predefinedPlaces: [],
  predefinedPlacesAlwaysVisible: false,
  query: {
    key: 'missing api key',
    language: 'en',
    types: 'geocode',
  },
  styles: {},
  suppressDefaultStyles: false,
  textInputHide: false,
  textInputProps: {},
  timeout: 20000,
};

export default { GooglePlacesAutocomplete };
