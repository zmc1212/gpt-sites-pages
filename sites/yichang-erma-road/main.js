"use strict";

const byId = (id) => document.getElementById(id);
const stage = byId("stage");
const allPlaces = window.ermaPlaces;
const places = new Map(allPlaces.map((place) => [place.id, place]));
const featured = ["postal", "manyi", "taigu", "osaka", "station", "court"];
const areaEntry = { all: "overview", river: "postal", erma: "manyi", redstar: "station", fusui: "cima" };
const homeShot = "postal-gate-evening";
const hero = "assets/postal-hero.jpg";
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
const guideTrigger = byId("guide-trigger");
const guideStart = byId("guide-start");
const guideStorageKey = "erma-road:operation-guide-seen";

const modeButtons = [...document.querySelectorAll("button[data-mode]")];
const areaButtons = [...document.querySelectorAll("button[data-area]")];
const routeButtons = [...document.querySelectorAll("button[data-route]")];
const state = {place: "postal", angle: 0, mode: "model", orbit: false, cover: true, list: "featured", filter: ""};
let viewer;
let guideOpened = false;

const normalize = (text) => text.normalize("NFKC").toLowerCase().replace(/[\s·、，,]/g, "");
const cards = new Map(allPlaces.map((place) => {
  const button = document.createElement("button");
  const image = document.createElement("img");
  const label = document.createElement("span");
  button.className = "point-card";
  button.type = "button";
  button.dataset.place = place.id;
  button.title = place.title + " · " + place.address;
  image.src = place.thumb;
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
  setImage(renderImage, shot.render, place.title + " · " + shot.label + "渲染");
  byId("render-caption").textContent = place.title + " · " + shot.label + "渲染";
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

function show() {
  const place = places.get(state.place);
  const shot = currentShot();
  const isModel = state.mode === "model";
  stage.dataset.mode = state.mode;
  stage.dataset.shot = shot.id;
  stage.dataset.cover = String(state.cover || !viewer);
  comparison.hidden = isModel;
  if (state.cover || !viewer) setImage(poster, shot.id === homeShot ? hero : shot.render);
  if (!isModel) showMedia(place, shot);

  byId("view-title").textContent = place.title;
  byId("view-context").textContent = shot.label;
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
    viewer.setShot(shot.id);
    viewer.setOrbit(state.orbit && isModel);
  }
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
  byId("no-results").hidden = ids.length > 0;
  byId("points-scroll").scrollTop = 0;
  allButton.setAttribute("aria-pressed", String(state.list === "all" && !query));
  byId("list-label").textContent = state.list === "all" && !query ? "常用点位" : "全部点位";
}

function setPanel(open, moveFocus = false) {
  stage.dataset.panel = open ? "open" : "closed";
  panelMenu.hidden = !open;
  panelOpen.hidden = open;
  if (moveFocus) (open ? panelClose : panelOpen).focus({preventScroll: true});
}

function selectPlace(id) {
  if (state.place === id) return;
  state.place = id;
  state.angle = 0;
  state.orbit = false;
  state.cover = currentShot().id === homeShot;
  show();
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
  state.orbit = false;
  state.cover = currentShot().id === homeShot;
  show();
});
for (const button of modeButtons) {
  button.addEventListener("click", () => {
    state.mode = button.dataset.mode;
    state.orbit = false;
    status.hidden = Boolean(viewer) || state.mode === "compare";
    show();
    showFirstGuide();
  });
}
turn.addEventListener("click", () => {
  revealViewer();
  state.orbit = !state.orbit;
  show();
});
reset.addEventListener("click", () => {
  state.orbit = false;
  state.cover = currentShot().id === homeShot;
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

setPanel(!narrow.matches);
showList();
show();
if (location.protocol === "file:") {
  showGallery("三维浏览需从本地 HTTP 服务打开。");
} else {
  import("./viewer.js?v=2.3").then(({ createViewer }) => createViewer(byId("canvas-host"), {
    initialShot: homeShot,
    onInteraction: revealViewer,
  })).then((result) => {
    viewer = result;
    stage.dataset.ready = "true";
    status.hidden = true;
    guideTrigger.hidden = false;
    show();
    showFirstGuide();
  }).catch((error) => {
    console.error("无法启动三维街区", error);
    showGallery("三维加载失败，仍可查看已收录的渲染和实拍。");
  });
}
