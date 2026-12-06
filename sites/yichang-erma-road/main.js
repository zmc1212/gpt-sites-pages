"use strict";

const byId = (id) => document.getElementById(id);
const stage = byId("stage");
const allPlaces = window.ermaPlaces;
const places = new Map(allPlaces.map((place) => [place.id, place]));
const featured = ["manyi", "bakery", "yaomei", "station", "court", "yunmu", "taigu", "cima", "qianghua", "postal", "osaka"];
const areaEntry = { all: "overview", river: "postal", erma: "manyi", redstar: "station", fusui: "cima" };
const homeShot = "manyi-wide";
const hero = "assets/manyi-entry.webp";
const narrow = matchMedia("(max-width: 760px)");

const poster = byId("poster");
const status = byId("load-status");
const comparison = byId("compare");
const comparisonPair = byId("compare-pair");
const renderImage = byId("render-image");
const referenceImage = byId("reference-image");
const sourceLink = byId("source-link");
const angleSwitch = byId("angle-switch");
const panelMenu = byId("viewpoint-menu");
const panelOpen = byId("panel-open");
const panelClose = byId("panel-close");
const pointList = byId("point-list");
const search = byId("place-search");
const allButton = byId("all-places");
const turn = byId("turn");
const reset = byId("reset");
const fullscreen = byId("fullscreen");
const operationGuide = byId("operation-guide");
const navigationSwitch = byId("navigation-switch");
const stroll = byId("stroll");
const redstarWalk = byId("redstar-walk");
const bakeryWalk = byId("bakery-walk");
const walkDistance = byId("walk-distance");
const guideTrigger = byId("guide-trigger");
const guideStart = byId("guide-start");
const guideStorageKey = "erma-road:operation-guide-seen";

const modeButtons = [...document.querySelectorAll("button[data-mode]")];
const areaButtons = [...document.querySelectorAll("button[data-area]")];
const routeButtons = [...document.querySelectorAll("button[data-route]")];
const query = new URLSearchParams(location.search);
const entry = places.has(query.get("place")) ? query.get("place") : "manyi";
const initialAngle = Math.max(0, places.get(entry).shots.findIndex(shot => shot.id === query.get("shot")));
const state = {place: entry, angle: initialAngle, mode: "model", orbit: false, cover: true, list: "featured", filter: ""};
let viewer;
let guideOpened = false;
let navigation = "walk";
let tour = null;
let activeRoute = null;
let tourStop = "";
let quality = "loading";
let qualityNotice;
const tours = {
  manyi: {place:"manyi", label:"绕行满意楼", arrival:"已回到满意楼街口"},
  redstar: {place:"manyi", label:"从满意楼走红星路", arrival:"已到太古楼留光院门"},
  postal: {place:"postal-river", label:"穿行邮政巷", arrival:"已到巷门内"},
  bakery: {place:"bakery", shot:"bakery-approach", label:"从街口走到橱窗", arrival:"已到童心吉橱窗前"},
  zili: {place:"yaomei", shot:"zili-shopfronts", label:"沿自立路看邻铺", arrival:"已到转角后的白招牌铺面"},
};

function tourName() {
  if (activeRoute) return activeRoute;
  if (state.place.startsWith("postal")) return "postal";
  if (state.place === "manyi") return "manyi";
  if (state.place === "bakery") return "bakery";
  if (state.place === "yaomei") return "zili";
  if (["taigu","yunmu","station","court","redstar-13"].includes(state.place)) return "redstar";
  return null;
}

function walkTools() {
  const enabled = Boolean(viewer) && state.mode === "model";
  const name = tourName();
  stage.dataset.navigation = navigation;
  navigationSwitch.hidden = !enabled || state.place === "overview";
  navigationSwitch.textContent = navigation === "walk" ? "机位环视" : "返回步行";
  stroll.hidden = !enabled || !name;
  redstarWalk.hidden = !enabled || !!tour || state.place !== "manyi";
  bakeryWalk.hidden = redstarWalk.hidden;
  byId("stroll-label").textContent = tour === "playing" ? "暂停步行" : tour === "paused" ? "继续步行" :
    tours[name]?.label || "";
  stroll.setAttribute("aria-pressed",String(tour === "playing"));
  if (tour) {
    byId("view-context").textContent = tourStop || (name === "postal" ? "临江口至门内" : "满意楼街口");
  }
}

function showQuality(value) {
  quality = value;
  stage.dataset.quality = value;
  clearTimeout(qualityNotice);
  if (state.mode !== "model") return;
  status.textContent = value === "fallback" ? "正在显示街区基础模型，可继续步行或查看实拍。" : "正在载入附近建筑细节…";
  if (value === "loading" && viewer && !state.cover && status.hidden) {
    qualityNotice=setTimeout(()=>{
      if (quality==="loading" && state.mode==="model") status.hidden=false;
    },400);
    return;
  }
  status.hidden = value === "ready";
  if (value !== "loading" && viewer) revealViewer();
}

function showDistance(metres, length, stop) {
  if (stop && stop!==tourStop) {
    tourStop=stop;
    if (tour) byId("view-context").textContent=stop;
  }
  if (!length) tourStop="";
  const visible = metres >= .1 || Boolean(length);
  if (walkDistance.hidden === visible) walkDistance.hidden = !visible;
  if (!visible) return;
  const label = length ? metres.toFixed(1) + " / " + length.toFixed(1) + " 米" : "已走 " + metres.toFixed(1) + " 米";
  if (walkDistance.textContent !== label) walkDistance.textContent = label;
}

const normalize = (text) => text.normalize("NFKC").toLowerCase().replace(/[\s·、，,]/g, "");
const hasRecentPhoto = (place) => place.shots.some(shot => shot.photo && !shot.photo.archive);
const cards = new Map(allPlaces.map((place) => {
  const button = document.createElement("button");
  const image = document.createElement("img");
  const label = document.createElement("span");
  button.className = "point-card";
  button.type = "button";
  button.dataset.place = place.id;
  button.title = place.title + " · " + place.address + (hasRecentPhoto(place) ? "" : " · 档案外观，现貌待核");
  image.dataset.src = place.thumb;
  image.alt = "";
  image.width = 288;
  image.height = 174;
  image.loading = "lazy";
  label.textContent = place.title;
  button.append(image, label);
  return [place.id, {button, searchText: normalize(place.title + place.address)}];
}));

function currentShot() {
  return places.get(state.place).shots[state.angle];
}

function setImage(image, path, alt) {
  if (image.getAttribute("src") !== path) image.src = path;
  if (alt !== undefined) image.alt = alt;
}

function setCurrent(button, value) {
  if (value) button.setAttribute("aria-current", "location");
  else button.removeAttribute("aria-current");
}

function showMedia(place, shot) {
  const caption = place.title + " · " + shot.label + (shot.walkView ? " · 网页漫游画面" : " · 工程渲染");
  setImage(renderImage, shot.walkView || shot.render, caption);
  byId("render-caption").textContent = caption;
  const photo = shot.photo;
  byId("photo-figure").hidden = !photo;
  byId("no-photo").hidden = Boolean(photo);
  comparisonPair.classList.toggle("has-photo", Boolean(photo));
  if (photo) {
    setImage(referenceImage, photo.image, place.title + "实拍");
    sourceLink.href = photo.source;
    sourceLink.textContent = photo.caption;
  }
}

function showAngles(place) {
  angleSwitch.hidden = place.shots.length < 2;
  if (angleSwitch.dataset.place !== place.id) {
    angleSwitch.dataset.place = place.id;
    const buttons = place.shots.map((shot, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.angle = index;
      button.textContent = shot.label;
      return button;
    });
    angleSwitch.replaceChildren(...buttons);
  }
  for (const button of angleSwitch.children) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.angle) === state.angle));
  }
}

function show(keepWalkingPose = false) {
  const place = places.get(state.place);
  const shot = currentShot();
  const isModel = state.mode === "model";
  stage.dataset.mode = state.mode;
  stage.dataset.shot = shot.id;
  stage.dataset.cover = String(state.cover || !viewer);
  comparison.hidden = isModel;
  if (state.cover || !viewer) setImage(poster, shot.id === homeShot ? hero : shot.walkView || shot.render);
  if (!isModel) showMedia(place, shot);

  byId("view-title").textContent = place.title;
  byId("view-context").textContent = shot.label + (shot.photo?.archive || !hasRecentPhoto(place) ? " · 现貌待核" : "");
  showAngles(place);
  for (const button of areaButtons) setCurrent(button, button.dataset.area === place.area);
  for (const button of routeButtons) setCurrent(button, button.dataset.route === place.id);
  for (const [id, card] of cards) setCurrent(card.button, id === place.id);
  for (const button of modeButtons) button.setAttribute("aria-pressed", String(button.dataset.mode === state.mode));
  reset.disabled = !viewer || !isModel;
  turn.disabled = !viewer || !isModel;
  turn.setAttribute("aria-pressed", String(state.orbit));
  byId("turn-label").textContent = state.orbit ? "暂停环绕" : "自动环绕";
  byId("turn-icon").setAttribute("href", state.orbit ? "#icon-pause" : "#icon-play");

  if (viewer) {
    viewer.setActive(isModel && !operationGuide.open);
    if (!keepWalkingPose) viewer.setShot(shot.id);
    viewer.setOrbit(state.orbit && isModel);
  }
  walkTools();
}

function showList() {
  const query = normalize(search.value);
  let ids;
  if (query) {
    ids = allPlaces.filter((place) => cards.get(place.id).searchText.includes(query)).map((place) => place.id);
  } else if (state.list === "area") {
    ids = allPlaces.filter((place) => place.area === state.filter).map((place) => place.id);
  } else {
    ids = state.list === "all" ? allPlaces.map((place) => place.id) : featured;
  }
  pointList.replaceChildren(...ids.map((id) => cards.get(id).button));
  if (!panelMenu.hidden) loadPointImages();
  byId("no-results").hidden = ids.length > 0;
  byId("points-scroll").scrollTop = 0;
  allButton.setAttribute("aria-pressed", String(state.list === "all" && !query));
  byId("list-label").textContent = state.list === "all" && !query ? "常用点位" : "全部点位";
}

function loadPointImages() {
  for (const image of pointList.querySelectorAll("img[data-src]")) {
    image.src = image.dataset.src;
    delete image.dataset.src;
  }
}

function setPanel(open, moveFocus = false) {
  stage.dataset.panel = open ? "open" : "closed";
  panelMenu.hidden = !open;
  if (open) loadPointImages();
  panelOpen.hidden = open;
  if (moveFocus) (open ? panelClose : panelOpen).focus({preventScroll: true});
}

function selectPlace(id) {
  if (state.place === id) return;
  state.place = id;
  state.angle = 0;
  state.orbit = false;
  stage.dataset.moving = "false";
  state.cover = !viewer;
  show();
}

function interaction() {
  revealViewer();
  stage.dataset.moving = "true";
  if (!tour && state.mode === "model" && navigation === "walk") byId("view-context").textContent = "自由步行";
}

function revealViewer() {
  if (!viewer || !state.cover) return;
  state.cover = false;
  stage.dataset.cover = "false";
}

pointList.addEventListener("click", (event) => {
  const card = event.target.closest("button[data-place]");
  if (!card) return;
  selectPlace(card.dataset.place);
  if (narrow.matches) setPanel(false, true);
});
search.addEventListener("input", showList);
allButton.addEventListener("click", () => {
  state.list = state.list === "all" && !search.value ? "featured" : "all";
  search.value = "";
  showList();
});
panelOpen.addEventListener("click", () => setPanel(true, true));
panelClose.addEventListener("click", () => setPanel(false, true));
narrow.addEventListener("change", () => setPanel(!narrow.matches));

for (const button of areaButtons) {
  button.addEventListener("click", () => {
    const area = button.dataset.area;
    search.value = "";
    state.list = area === "all" ? "all" : "area";
    state.filter = area;
    showList();
    selectPlace(areaEntry[area]);
  });
}
for (const button of routeButtons) {
  button.addEventListener("click", () => {
    const id = button.dataset.route;
    const outsideFilter = state.list === "area" && state.filter !== places.get(id).area;
    if (outsideFilter || search.value) {
      if (outsideFilter) state.list = "featured";
      search.value = "";
      showList();
    }
    selectPlace(id);
  });
}
angleSwitch.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-angle]");
  if (!button || state.angle === Number(button.dataset.angle)) return;
  state.angle = Number(button.dataset.angle);
  stage.dataset.moving = "false";
  state.orbit = false;
  state.cover = !viewer;
  show();
});
for (const button of modeButtons) {
  button.addEventListener("click", () => {
    state.mode = button.dataset.mode;
    state.orbit = false;
    status.hidden = Boolean(viewer) || state.mode === "compare";
    show();
    if (viewer && state.mode === "model") showQuality(quality);
    showFirstGuide();
  });
}
turn.addEventListener("click", () => {
  revealViewer();
  state.orbit = !state.orbit;
  show();
});
navigationSwitch.addEventListener("click", () => {
  state.orbit = false;
  revealViewer();
  viewer.setNavigation(navigation === "walk" ? "orbit" : "walk");
  show();
  viewer.focus();
});
function toggleStroll(requested) {
  const name = typeof requested === "string" ? requested : tourName();
  const route = tours[name];
  if (!route) return;
  const starting = !tour;
  if (starting) {
    state.place = route.place;
    state.angle = route.shot ? places.get(state.place).shots.findIndex(shot=>shot.id===route.shot) : 0;
    state.cover = state.orbit = false;
    stage.dataset.moving = "true";
    setPanel(false);
    show(true);
  }
  activeRoute=name;
  viewer.toggleTour(name, starting ? currentShot().id : null);
  viewer.focus();
}
stroll.addEventListener("click", toggleStroll);
redstarWalk.addEventListener("click", () => toggleStroll("redstar"));
bakeryWalk.addEventListener("click", () => toggleStroll("bakery"));
// A touch browser can suppress the next compatibility click after panning the
// canvas. Accept a tap directly and suppress its synthetic click if delivered.
for (const button of [stroll,...modeButtons]) {
  let firstTouch=null;
  button.addEventListener("touchstart", event => {
    firstTouch=event.touches.length===1 ? event.touches[0] : null;
  }, {passive:true});
  button.addEventListener("touchcancel", () => { firstTouch=null; });
  button.addEventListener("touchend", event => {
    const start=firstTouch, end=event.changedTouches[0];
    firstTouch=null;
    if (!event.cancelable || !start || start.identifier!==end.identifier ||
        Math.hypot(end.clientX-start.clientX,end.clientY-start.clientY)>10 ||
        !button.contains(document.elementFromPoint(end.clientX,end.clientY))) return;
    event.preventDefault();
    button.click();
  }, {passive:false});
}
reset.addEventListener("click", () => {
  state.orbit = false;
  state.cover = false;
  stage.dataset.moving = "false";
  viewer.setShot(currentShot().id, true);
  show();
});

function updateFullscreen() {
  const expanded = document.fullscreenElement === stage || stage.dataset.immersive === "true";
  fullscreen.setAttribute("aria-pressed", String(expanded));
  byId("fullscreen-label").textContent = expanded ? "退出全屏" : "全屏";
}

fullscreen.addEventListener("click", async () => {
  fullscreen.disabled = true;
  try {
    if (stage.dataset.immersive === "true") {
      stage.dataset.immersive = "false";
    } else if (document.fullscreenElement === stage) {
      await document.exitFullscreen();
    } else {
      try {
        await stage.requestFullscreen();
      } catch {
        stage.dataset.immersive = "true";
      }
    }
  } finally {
    fullscreen.disabled = false;
    updateFullscreen();
  }
});
document.addEventListener("fullscreenchange", updateFullscreen);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || stage.dataset.immersive !== "true" || operationGuide.open) return;
  stage.dataset.immersive = "false";
  updateFullscreen();
  fullscreen.focus({preventScroll: true});
});

function hasSeenGuide() {
  try {
    return localStorage.getItem(guideStorageKey) === "1";
  } catch {
    return false;
  }
}

function openGuide(firstVisit = false) {
  if (operationGuide.open) return;
  guideOpened = true;
  operationGuide.returnValue = "";
  guideStart.textContent = firstVisit ? "开始探索" : "继续探索";
  viewer?.setActive(false);
  operationGuide.showModal();
}

function showFirstGuide() {
  if (viewer && state.mode === "model" && !guideOpened && !hasSeenGuide()) openGuide(true);
}

guideTrigger.addEventListener("click", () => openGuide());
operationGuide.addEventListener("close", () => {
  try {
    localStorage.setItem(guideStorageKey, "1");
  } catch {
    // The guide still works when the browser blocks local storage.
  }
  if (state.mode === "model") {
    viewer?.setActive(true);
    if (operationGuide.returnValue === "start") viewer?.focus();
  }
});

function showGallery(message) {
  state.mode = "compare";
  modeButtons[0].disabled = true;
  modeButtons[0].title = message;
  status.textContent = message;
  show();
}

setPanel(false);
showList();
show();
if (location.protocol === "file:") {
  showGallery("三维浏览需从本地 HTTP 服务打开。");
} else {
  import("./viewer.js?v=6.8").then(({ createViewer }) => createViewer(byId("canvas-host"), {
    initialShot: currentShot().id,
    onInteraction: interaction,
    onNavigation(value) { navigation=value; walkTools(); },
    onFrontReady: revealViewer,
    onQuality: showQuality,
    onDistance: showDistance,
    onTour(value,finished) {
      const route=activeRoute;
      tour=value;
      if (!tour) activeRoute=null;
      if (finished && route==="redstar") {
        state.place="taigu";
        state.angle=0;
        show(true);
      }
      if (finished && route==="bakery") {
        state.angle=places.get("bakery").shots.findIndex(shot=>shot.id==="bakery-window");
        show(true);
      }
      if (finished && route) byId("view-context").textContent = tours[route].arrival;
      else if (!tour && stage.dataset.moving === "true") byId("view-context").textContent = "自由步行";
      walkTools();
    },
  })).then((result) => {
    viewer = result;
    stage.dataset.ready = "true";
    guideTrigger.hidden = false;
    show();
    showQuality(quality);
    showFirstGuide();
  }).catch((error) => {
    console.error("无法启动三维街区", error);
    showGallery("三维加载失败，仍可查看已收录的渲染和实拍。");
  });
}
