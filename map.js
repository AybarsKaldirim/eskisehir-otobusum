const DEFAULT_CENTER = [39.776, 30.52];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function coordinates(stop) {
  const point = Array.isArray(stop?.p) ? stop.p[0] : null;
  const lat = Number(point?.y);
  const lng = Number(point?.x);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 35 || lat > 43 || lng < 25 || lng > 46) return null;
  return [lat, lng];
}

function decodePolyline(encoded) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > 200_000) return [];
  const points = [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;

  try {
    while (index < encoded.length && points.length < 15_000) {
      const deltas = [];
      for (let axis = 0; axis < 2; axis++) {
        let result = 0;
        let shift = 0;
        let byte;
        do {
          if (index >= encoded.length || shift > 30) return [];
          byte = encoded.charCodeAt(index++) - 63;
          if (byte < 0 || byte > 63) return [];
          result |= (byte & 0x1f) << shift;
          shift += 5;
        } while (byte >= 0x20);
        deltas.push(result & 1 ? ~(result >> 1) : result >> 1);
      }
      latitude += deltas[0];
      longitude += deltas[1];
      const point = [latitude / 100_000, longitude / 100_000];
      if (point[0] >= 35 && point[0] <= 43 && point[1] >= 25 && point[1] <= 46) points.push(point);
    }
  } catch {
    return [];
  }
  return points;
}

function stopName(stop) {
  const name = String(stop?.n ?? '').trim();
  return name && !name.includes('\uFFFD') ? name : 'Durak';
}

function stopDescription(stop) {
  const description = String(stop?.d ?? '').trim();
  return description && !description.includes('\uFFFD') ? description : '';
}

function pointIcon(L, type) {
  const label = type === 'origin' ? 'A' : 'B';
  return L.divIcon({
    className: 'journey-marker-wrap',
    html: `<span class="journey-marker journey-marker-${type}">${label}</span>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22]
  });
}

function markerIcon(L, stop, { favorite, selected, nearest }) {
  const label = stopName(stop);
  const size = label.length > 4 ? 48 : 40;
  const classes = ['map-stop-pin'];
  if (favorite) classes.push('is-favorite');
  if (nearest) classes.push('is-nearest');
  if (selected) classes.push('is-selected');
  return L.divIcon({
    className: 'map-stop-icon',
    html: `<span class="${classes.join(' ')}">${escapeHtml(label)}</span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    tooltipAnchor: [0, -size / 2]
  });
}

const LOCATE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3.2"></circle><circle cx="12" cy="12" r="7.5"></circle><path d="M12 1.8v2.7M12 19.5v2.7M1.8 12h2.7M19.5 12h2.7"></path></svg>';

function formatDistance(km) {
  return km < 1 ? `${Math.max(10, Math.round(km * 1000 / 10) * 10)} m` : `${km.toFixed(1).replace('.', ',')} km`;
}

function walkMinutes(km) {
  return Math.max(1, Math.round(km / 4.2 * 60));
}

function formatWalk(km) {
  return `${formatDistance(km)} · ${walkMinutes(km)} dk yürüme`;
}

const PICK_MODES = new Set(['origin', 'destination', 'home', 'work']);
const PLACE_LABELS = { home: 'Ev', work: 'İş' };

export function createTransitMap({ element, stops, onSelectStop, onPickPoint, onLocate, onSuggestion }) {
  const L = window.L;
  if (!L || typeof L.markerClusterGroup !== 'function') {
    element.innerHTML = '<p class="map-unavailable">Harita şu anda yüklenemedi. Durak aramayı kullanabilirsiniz.</p>';
    return null;
  }

  const map = L.map(element, {
    center: DEFAULT_CENTER,
    zoom: 12,
    minZoom: 8,
    maxZoom: 19,
    zoomControl: false,
    scrollWheelZoom: false,
    fadeAnimation: false,
    zoomAnimation: false,
    markerZoomAnimation: false
  });
  const baseLayer = L.tileLayer('https://tile.openstreetmap.de/{z}/{x}/{y}.png', {
    minZoom: 0,
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap katkıda bulunanlar</a>'
  });
  baseLayer.on('tileload', (event) => {
    event.tile.style.visibility = 'visible';
    event.tile.style.opacity = '1';
  });
  baseLayer.addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  let locateButton = null;
  const LocateControl = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd() {
      const wrap = L.DomUtil.create('div', 'leaflet-bar map-locate-control');
      locateButton = L.DomUtil.create('button', 'map-locate-button', wrap);
      locateButton.type = 'button';
      locateButton.title = 'Konumuma git';
      locateButton.setAttribute('aria-label', 'Konumuma git');
      locateButton.innerHTML = LOCATE_ICON;
      L.DomEvent.disableClickPropagation(wrap);
      L.DomEvent.on(locateButton, 'click', (event) => {
        L.DomEvent.preventDefault(event);
        if (typeof onLocate === 'function') onLocate();
      });
      return wrap;
    }
  });
  new LocateControl().addTo(map);

  let nearestCard = null;
  let suggestionCard = null;
  const CardsControl = L.Control.extend({
    options: { position: 'bottomleft' },
    onAdd() {
      const wrap = L.DomUtil.create('div', 'map-cards');
      suggestionCard = L.DomUtil.create('button', 'map-suggestion-card', wrap);
      suggestionCard.type = 'button';
      suggestionCard.hidden = true;
      nearestCard = L.DomUtil.create('button', 'map-nearest-card', wrap);
      nearestCard.type = 'button';
      nearestCard.hidden = true;
      L.DomEvent.disableClickPropagation(wrap);
      L.DomEvent.disableScrollPropagation(wrap);
      L.DomEvent.on(nearestCard, 'click', (event) => {
        L.DomEvent.preventDefault(event);
        if (nearestStopId != null) onSelectStop(nearestStopId);
      });
      L.DomEvent.on(suggestionCard, 'click', (event) => {
        L.DomEvent.preventDefault(event);
        if (typeof onSuggestion === 'function') onSuggestion();
      });
      return wrap;
    }
  });
  new CardsControl().addTo(map);
  let suggestionContent = null;

  const stopLayer = L.markerClusterGroup({
    maxClusterRadius: 42,
    showCoverageOnHover: false,
    spiderfyOnMaxZoom: true,
    zoomToBoundsOnClick: true,
    disableClusteringAtZoom: 16,
    animate: false,
    chunkedLoading: true
  }).addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const arrowLayer = L.layerGroup().addTo(map);
  const endpointLayer = L.layerGroup().addTo(map);
  const userLayer = L.layerGroup().addTo(map);
  const placeLayer = L.layerGroup().addTo(map);
  let previousPlacesKey = '';
  let userPoint = null;
  let nearestStopId = null;
  let nearestInfo = null;
  let nearestVisible = true;
  let userMovedMap = false;
  map.on('dragstart', () => { userMovedMap = true; });
  let currentRoute = null;
  let currentRouteId = null;
  let selectedStopId = null;
  let pickMode = 'browse';
  let favoriteIds = new Set();
  let showFavoritesOnly = false;
  let previousFavoritesKey = '';
  let previousFavoritesOnly = null;
  let previousSelectedStopId = null;
  let previousEndpointKey = '';
  let routePoints = [];

  function visibleStops() {
    const routeStopIds = currentRoute ? new Set((currentRoute.s || []).map(String)) : null;
    return stops.filter((stop) => {
      if (!coordinates(stop)) return false;
      if (routeStopIds && !routeStopIds.has(String(stop.id))) return false;
      if (showFavoritesOnly && !favoriteIds.has(String(stop.id))) return false;
      return true;
    });
  }

  function drawStops() {
    stopLayer.clearLayers();
    const markers = [];
    for (const stop of visibleStops()) {
      const point = coordinates(stop);
      const marker = L.marker(point, {
        title: `Durak ${stopName(stop)}${stopDescription(stop) ? `, ${stopDescription(stop)}` : ''}`,
        alt: `Durak ${stopName(stop)}`,
        icon: markerIcon(L, stop, {
          favorite: favoriteIds.has(String(stop.id)),
          nearest: String(stop.id) === String(nearestStopId),
          selected: String(stop.id) === String(selectedStopId)
        }),
        keyboard: true,
        riseOnHover: true
      });
      marker.bindTooltip(escapeHtml(stopDescription(stop) || `Durak ${stopName(stop)}`), { direction: 'top', offset: [0, -8] });
      marker.on('click', () => {
        if (pickMode !== 'browse' && typeof onPickPoint === 'function') onPickPoint({ latitude: point[0], longitude: point[1] });
        else onSelectStop(stop.id);
      });
      markers.push(marker);
    }
    stopLayer.addLayers(markers);
  }

  function drawDirectionArrows(points) {
    // Ok aralığı ekran pikseline göre: her yakınlaştırmada yeniden dizilir, üst üste binmez.
    arrowLayer.clearLayers();
    if (!points || points.length < 2) return;
    const zoom = map.getZoom();
    const projected = points.map((point) => map.project(point, zoom));
    const SPACING = 90;
    let next = SPACING / 2;
    let walked = 0;
    for (let i = 1; i < projected.length; i++) {
      const a = projected[i - 1];
      const b = projected[i];
      const segment = a.distanceTo(b);
      while (segment > 0 && walked + segment >= next) {
        const t = (next - walked) / segment;
        const at = map.unproject(L.point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t), zoom);
        const degrees = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
        L.marker(at, {
          icon: L.divIcon({ className: 'route-arrow-wrap', html: `<span class="route-arrow" style="transform: rotate(${degrees.toFixed(1)}deg)"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4.5 15 10l-9 5.5z"></path></svg></span>`, iconSize: [20, 20], iconAnchor: [10, 10] }),
          interactive: false,
          keyboard: false
        }).addTo(arrowLayer);
        next += SPACING;
      }
      walked += segment;
    }
  }

  function drawRoute(route) {
    routeLayer.clearLayers();
    arrowLayer.clearLayers();
    routePoints = [];
    if (!route) return;
    routePoints = decodePolyline(route.path);
    if (routePoints.length < 2) {
      routePoints = (route.s || []).map((id) => stops.find((stop) => String(stop.id) === String(id))).filter(Boolean).map(coordinates).filter(Boolean);
    }
    if (routePoints.length >= 2) {
      L.polyline(routePoints, {
        color: '#fff',
        weight: 12,
        opacity: 0.85,
        interactive: false,
        lineCap: 'round',
        lineJoin: 'round'
      }).addTo(routeLayer);
      L.polyline(routePoints, {
        color: '#0757b5',
        weight: 7,
        opacity: 0.95,
        lineCap: 'round',
        lineJoin: 'round'
      }).addTo(routeLayer);
      drawDirectionArrows(routePoints);
    }
  }

  function drawEndpoints(origin, destination) {
    endpointLayer.clearLayers();
    for (const [point, type, label] of [[origin, 'origin', 'Başlangıç'], [destination, 'destination', 'Varış']]) {
      if (!point || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) continue;
      const marker = L.marker([point.latitude, point.longitude], {
        icon: pointIcon(L, type),
        title: label,
        alt: label,
        keyboard: true,
        zIndexOffset: 1000
      }).bindTooltip(label, { direction: 'top', offset: [0, -16] });
      endpointLayer.addLayer(marker);
    }
  }

  function renderSuggestionCard() {
    if (!suggestionCard) return;
    if (!suggestionContent || !nearestVisible || pickMode !== 'browse') {
      suggestionCard.hidden = true;
      return;
    }
    const { kicker, title, detail, label } = suggestionContent;
    suggestionCard.hidden = false;
    suggestionCard.setAttribute('aria-label', `${kicker}. ${title}. ${detail}. Ayrıntı için dokunun.`);
    suggestionCard.innerHTML = `<span class="map-suggestion-badge">${escapeHtml(label)}</span><span class="map-nearest-copy"><small>${escapeHtml(kicker)}</small><strong>${escapeHtml(title)}</strong><span>${escapeHtml(detail)}</span></span><span class="map-nearest-arrow" aria-hidden="true">›</span>`;
  }

  function drawPlaces(places) {
    const key = ['home', 'work'].map((type) => places?.[type] ? `${places[type].latitude},${places[type].longitude}` : '').join('|');
    if (key === previousPlacesKey) return;
    previousPlacesKey = key;
    placeLayer.clearLayers();
    for (const type of ['home', 'work']) {
      const place = places?.[type];
      if (!place || !Number.isFinite(place.latitude) || !Number.isFinite(place.longitude)) continue;
      L.marker([place.latitude, place.longitude], {
        icon: L.divIcon({ className: 'place-marker-wrap', html: `<span class="place-marker place-marker-${type}">${PLACE_LABELS[type]}</span>`, iconSize: [40, 40], iconAnchor: [20, 20] }),
        title: PLACE_LABELS[type],
        alt: PLACE_LABELS[type],
        interactive: false,
        keyboard: false,
        zIndexOffset: 800
      }).addTo(placeLayer);
    }
  }

  function renderNearestCard() {
    renderSuggestionCard();
    if (!nearestCard) return;
    if (!nearestInfo || !nearestVisible || pickMode !== 'browse') {
      nearestCard.hidden = true;
      return;
    }
    const { stop, distanceKm } = nearestInfo;
    const title = stopDescription(stop) || `Durak ${stopName(stop)}`;
    nearestCard.hidden = false;
    nearestCard.setAttribute('aria-label', `En yakın durak: ${title}, ${formatWalk(distanceKm)}. Otobüsleri görmek için dokunun.`);
    nearestCard.innerHTML = `<span class="map-nearest-number">${escapeHtml(stopName(stop))}</span><span class="map-nearest-copy"><small>En yakın durak · ${walkMinutes(distanceKm)} dk yürüme</small><strong>${escapeHtml(title)}</strong><span>${escapeHtml(formatDistance(distanceKm))} uzakta · otobüsleri görmek için dokunun</span></span><span class="map-nearest-arrow" aria-hidden="true">›</span>`;
  }

  function isMobile() {
    return window.matchMedia('(max-width: 700px)').matches;
  }

  map.on('zoomend', () => {
    if (routePoints.length > 1) drawDirectionArrows(routePoints);
  });

  map.on('click', (event) => {
    if (pickMode !== 'browse' && typeof onPickPoint === 'function') onPickPoint({ latitude: event.latlng.lat, longitude: event.latlng.lng });
  });

  drawStops();
  const observer = new ResizeObserver(() => map.invalidateSize({ pan: false }));
  observer.observe(element);
  requestAnimationFrame(() => map.invalidateSize({ pan: false }));

  return {
    setSuggestion(content) {
      suggestionContent = content || null;
      renderSuggestionCard();
    },
    setLocating(active) {
      if (!locateButton) return;
      locateButton.classList.toggle('is-locating', Boolean(active));
      locateButton.disabled = Boolean(active);
    },
    showUser(location, nearest) {
      userLayer.clearLayers();
      userPoint = location ? [location.latitude, location.longitude] : null;
      const previousNearest = nearestStopId;
      nearestInfo = nearest || null;
      nearestStopId = nearest ? String(nearest.stop.id) : null;
      if (userPoint) {
        const accuracy = Number(location.accuracy);
        if (Number.isFinite(accuracy) && accuracy > 15) {
          L.circle(userPoint, { radius: Math.min(accuracy, 400), color: '#0757b5', weight: 1, opacity: 0.35, fillColor: '#0757b5', fillOpacity: 0.1, interactive: false }).addTo(userLayer);
        }
        L.marker(userPoint, {
          icon: L.divIcon({ className: 'user-location-wrap', html: '<span class="user-location-dot"></span>', iconSize: [26, 26], iconAnchor: [13, 13] }),
          title: 'Konumunuz',
          alt: 'Konumunuz',
          interactive: false,
          keyboard: false,
          zIndexOffset: 900
        }).addTo(userLayer);
      }
      if (previousNearest !== nearestStopId) drawStops();
      renderNearestCard();
    },
    focusUser({ onlyIfUntouched = false } = {}) {
      if (!userPoint) return false;
      if (onlyIfUntouched && userMovedMap) return false;
      const points = [userPoint];
      const nearestPoint = nearestInfo && nearestInfo.distanceKm <= 0.8 ? coordinates(nearestInfo.stop) : null;
      if (nearestPoint) points.push(nearestPoint);
      const mobile = isMobile();
      map.fitBounds(L.latLngBounds(points), {
        paddingTopLeft: [48, mobile ? 250 : 48],
        paddingBottomRight: [72, mobile ? 150 : 90],
        maxZoom: 17,
        animate: false
      });
      return true;
    },
    update({ route = null, selectedStop = null, favorites = [], favoritesOnly = false, origin = null, destination = null, pickMode: requestedPickMode = 'browse', showNearest = true, places = null } = {}) {
      favoriteIds = new Set([...favorites].map(String));
      showFavoritesOnly = favoritesOnly;
      selectedStopId = selectedStop == null ? null : String(selectedStop);
      pickMode = PICK_MODES.has(requestedPickMode) ? requestedPickMode : 'browse';
      nearestVisible = Boolean(showNearest);
      renderNearestCard();
      drawPlaces(places);
      const routeId = route == null ? null : String(route.id);
      const routeChanged = routeId !== currentRouteId;
      const favoritesKey = [...favoriteIds].sort().join(',');
      const markersChanged = routeChanged || favoritesKey !== previousFavoritesKey || showFavoritesOnly !== previousFavoritesOnly || selectedStopId !== previousSelectedStopId;
      const endpointKey = [origin?.latitude, origin?.longitude, destination?.latitude, destination?.longitude].join('|');
      const endpointsChanged = endpointKey !== previousEndpointKey;
      element.classList.toggle('is-picking-origin', pickMode === 'origin');
      element.classList.toggle('is-picking-destination', pickMode === 'destination' || pickMode === 'home' || pickMode === 'work');

      if (routeChanged) {
        currentRoute = route;
        currentRouteId = routeId;
        drawRoute(route);
      }
      if (markersChanged) drawStops();
      if (endpointsChanged) drawEndpoints(origin, destination);

      if (routeChanged && routePoints.length > 1) {
        // Telefonda üstte arama kutuları, altta panel var: güzergâhı aradaki görünür alana sığdır.
        const mobile = isMobile();
        const bottom = mobile ? Math.round(window.innerHeight * 0.42 + 92) : 32;
        map.fitBounds(L.latLngBounds(routePoints), { paddingTopLeft: [24, mobile ? 190 : 32], paddingBottomRight: [64, bottom], maxZoom: 15, animate: false });
        drawDirectionArrows(routePoints);
      } else if (selectedStopId && selectedStopId !== previousSelectedStopId) {
        const stop = stops.find((item) => String(item.id) === selectedStopId);
        const point = coordinates(stop);
        if (point) map.setView(point, Math.max(map.getZoom(), 15), { animate: false });
      } else if (endpointsChanged && origin && destination) {
        map.fitBounds(L.latLngBounds([[origin.latitude, origin.longitude], [destination.latitude, destination.longitude]]), { padding: [42, 42], maxZoom: 14, animate: false });
      } else if (endpointsChanged && destination) {
        map.setView([destination.latitude, destination.longitude], Math.max(map.getZoom(), 13), { animate: false });
      } else if (endpointsChanged && origin) {
        map.setView([origin.latitude, origin.longitude], Math.max(map.getZoom(), 13), { animate: false });
      } else if (routeChanged && !route && !selectedStopId) {
        if (!this.focusUser()) map.setView(DEFAULT_CENTER, 12, { animate: false });
      }

      previousEndpointKey = endpointKey;
      previousFavoritesKey = favoritesKey;
      previousFavoritesOnly = showFavoritesOnly;
      previousSelectedStopId = selectedStopId;
    },
    invalidate() {
      map.invalidateSize({ pan: false });
    },
    getMap() {
      return map;
    }
  };
}
