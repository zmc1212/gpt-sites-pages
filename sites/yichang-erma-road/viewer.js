import {
  ACESFilmicToneMapping, Color, DirectionalLight, EquirectangularReflectionMapping, Fog, Group,
  HemisphereLight, MathUtils, PCFShadowMap, PerspectiveCamera, PointLight, Scene, SpotLight, SRGBColorSpace,
  TextureLoader, Vector3, WebGLRenderer,
} from "three";
import { OrbitControls } from "./vendor/controls/OrbitControls.js";
import { GLTFLoader } from "./vendor/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "./vendor/libs/meshopt_decoder.module.js";
import { shareStreetTextures, staticStreetModel, streetBlocks } from "./street-scene.js?v=6.7";
import { walking, readGround } from "./walking.js?v=4.1";

const shopLights = {
  station: [[-14.655,10.574,12.345],"#fff4df",20],
  court: [[10.017,9.201,24.639],"#ffdfb1",16],
  bakery: [[-93.716,6.885,-10.054],"#ffe5bd",26],
};

async function json(name) {
  const r = await fetch("./assets/"+name+".json");
  if (!r.ok) throw new Error(name + " 读取失败 ("+r.status+")");
  return r.json();
}

export async function createViewer(host, events) {
  const canvas=document.createElement("canvas");
  const attributes={alpha:false,antialias:true,powerPreference:"high-performance"};
  // The street and sky cover the viewport. An opaque swap chain lets the browser
  // present it independently of the HUD where its compositor supports this.
  const context=canvas.getContext("webgl2",{...attributes,desynchronized:true});
  const renderer=new WebGLRenderer({canvas,context,...attributes});
  // Reading three driver shader logs on first use synchronises the render thread.
  // The visual regression suite enables these checks for every registered material.
  renderer.debug.checkShaderErrors=new URLSearchParams(location.search).has("shaderDebug");
  canvas.tabIndex=0;
  canvas.setAttribute("aria-label","二马路三维街景，拖动看向四周，WASD 或方向键步行");
  const small = matchMedia("(pointer: coarse)").matches;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1,small ? 1.5 : 1.75));
  renderer.toneMapping=ACESFilmicToneMapping;
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=PCFShadowMap;
  renderer.shadowMap.autoUpdate=false;

  if (MeshoptDecoder.supported && typeof Worker!=="undefined") {
    try {MeshoptDecoder.useWorkers(small || navigator.hardwareConcurrency<4 ? 1 : 2);}
    catch (error) {console.warn("街景解码使用主线程",error);}
  }
  const loader=new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  shareStreetTextures(loader,Math.min(8,renderer.capabilities.getMaxAnisotropy()));
  const walkData=json("streets");
  const streamData=json("streaming");
  let cameraSet,district,details,manifest,stream,ground,sky,paths,probes,continuousGround;
  try {
    [cameraSet,district,details,manifest,stream,ground,sky,paths,probes,continuousGround]=await Promise.all([
      json("cameras"),loader.loadAsync("./assets/district-walk.glb"),loader.loadAsync("./assets/details-walk.glb"),
      walkData,streamData,Promise.all([walkData,streamData]).then(([d,s])=>readGround(d.ground,d.bakerySpringGround,s.groundGrid)),
      new TextureLoader().loadAsync("./assets/surfaces/daylight.jpg"),json("walk-routes"),
      json("reflection-probes"),walkData.then(d=>d.groundModel ? loader.loadAsync("assets/blocks/"+d.groundModel) : null),
    ]);
  } catch (error) { renderer.dispose(); throw error; }
  sky.colorSpace=SRGBColorSpace;
  sky.mapping=EquirectangularReflectionMapping;
  const scene=new Scene(), nightSky=new Color("#303541");
  scene.matrixAutoUpdate=false;
  scene.environment=sky;
  scene.backgroundRotation.y=scene.environmentRotation.y=1.19;
  scene.fog=new Fog("#c4cbd0",190,1120);
  scene.add(staticStreetModel(district.scene),staticStreetModel(details.scene));
  if (continuousGround) scene.add(staticStreetModel(continuousGround.scene));
  function prepareNight(postal) {
    postal.traverse(obj=>{
      const mat=obj.material;
      if (mat?.name==="Canopy light") mat.emissiveIntensity=3.9;
      if (mat?.name==="Wall wash lens") mat.emissiveIntensity=1.2;
      if (mat?.name!=="Lantern silk") return;
      mat.emissiveIntensity=1.38;
      mat.onBeforeCompile=shader=>{
        shader.fragmentShader=shader.fragmentShader.replace("#include <emissivemap_fragment>",
          "#include <emissivemap_fragment>\n totalEmissiveRadiance *= vColor.rgb;");
      };
    });
  }
  const hemi=new HemisphereLight("#f2f3ff","#b6a893",1.12);
  const sun=new DirectionalLight("#fff2df",2.05);
  sun.castShadow=true;
  const shadow=sun.shadow;
  shadow.mapSize.setScalar(small ? 1024 : 2048);
  Object.assign(shadow.camera,{left:-38,right:38,top:38,bottom:-38,near:.5,far:150});
  shadow.camera.updateProjectionMatrix();
  shadow.normalBias=.027;
  shadow.bias=-.00012;
  const sunOffset=new Vector3(26,65,-11);
  const shop=new PointLight("#ffffff",0,14);
  const nightLights=new Group();
  for (const light of cameraSet.nightLights) {
    if (light.span) {
      // The original 2.95 m area light grazes the roof tiles across the entire lintel.
      const span=new Vector3().fromArray(light.span);
      const direction=new Vector3().fromArray(light.direction);
      for (let i=0;i<5;i++) {
        const spot=new SpotLight(new Color(...light.color),light.intensity/5,light.distance,.96,.72);
        spot.position.fromArray(light.position).addScaledVector(span,(i+.5)/5-.5);
        spot.target.position.copy(spot.position).add(direction);
        nightLights.add(spot,spot.target);
      }
      continue;
    }
    const lamp=new PointLight(new Color(...light.color),light.intensity,light.distance);
    lamp.position.fromArray(light.position);
    nightLights.add(lamp);
  }
  scene.add(hemi,sun,sun.target,shop,nightLights);
  const camera=new PerspectiveCamera(55,1,.045,2000);
  const controls=new OrbitControls(camera,canvas);
  controls.enableDamping=true;
  controls.dampingFactor=.12;
  controls.rotateSpeed=.64;
  controls.zoomSpeed=.8;
  controls.autoRotateSpeed=.72;
  const shadowCenter=new Vector3(Infinity,Infinity,Infinity);
  const lastShadowEye=new Vector3(Infinity,Infinity,Infinity);
  const shadowGL=renderer.getContext();
  const shadowPollDistanceSq=5.2**2;
  let shadowFence=null;
  let active=true,frame=0,previous,shotId,source,mode="walk",night=false;
  let hasWalked=false, walkLens=0;
  function redraw() {
    if (active && !frame) frame=requestAnimationFrame(draw);
  }
  function geometryChanged() { renderer.shadowMap.needsUpdate=true; redraw(); }
  const layers=new Map(), cityCells=new Map();
  let requiredLayers=[], streetQuality="loading";
  const streetFilmSky=new Color("#d3e4ee");
  const isStreetFilm=id=>id==="cube-crossing" || id==="erma-river-kerb";
  function syncLayers() {
    const city=layers.get("overview")?.value, postal=layers.get("night")?.value;
    const aerial=shotId==="manyi-near-aerial";
    const showCity=!!city && (shotId==="district-overview" || aerial && streetQuality==="ready");
    district.scene.visible=details.scene.visible=!showCity || aerial;
    const detailed=showCity && aerial ? new Set(blocks.activeCells()) : null;
    blocks.setOverviewCells(detailed);
    if (city) {
      city.visible=showCity;
      if (showCity) {
        for (const [obj,cell] of cityCells) obj.visible=!detailed?.has(cell);
      }
    }
    if (postal) postal.visible=night;
    const skyName=requiredLayers.find(key=>key.endsWith("-sky"));
    scene.background=night ? nightSky : isStreetFilm(shotId) ? streetFilmSky : layers.get(skyName)?.value || sky;
    const failed=requiredLayers.some(key=>layers.get(key)?.error);
    const loading=requiredLayers.some(key=>!layers.get(key)?.value);
    events.onQuality(failed || streetQuality==="fallback" ? "fallback" : loading ? "loading" : streetQuality);
  }
  async function loadLayer(key) {
    if (layers.has(key)) return;
    const entry={};layers.set(key,entry);
    try {
      if (key==="overview") {
        const models=await Promise.all(["district","details"].map(f=>loader.loadAsync("assets/"+f+".glb")));
        entry.value=new Group();entry.value.add(...models.map(m=>m.scene));scene.add(staticStreetModel(entry.value));
        entry.value.traverse(obj=>{
          const match=/^terrain-cell-(\d+)$/.exec(obj.name);
          if (match) {
            const code=Number(match[1]);
            cityCells.set(obj,(Math.floor(code/256)-16)+"_"+(Math.floor(code%256/4)-16));
          }
        });
      } else if (key==="night") {
        entry.value=(await loader.loadAsync("assets/postal-night.glb?v=3")).scene;
        prepareNight(entry.value);scene.add(staticStreetModel(entry.value));
      } else {
        entry.value=await new TextureLoader().loadAsync("assets/surfaces/"+key+".jpg");
        entry.value.colorSpace=SRGBColorSpace;entry.value.mapping=EquirectangularReflectionMapping;
      }
    } catch (error) {
      entry.error=error;
      console.warn("场景图层读取失败",key,error);
      setTimeout(()=>{layers.delete(key);if(requiredLayers.includes(key)) loadLayer(key);},4000);
    }
    syncLayers();geometryChanged();
  }
  const blocks=streetBlocks({
    scene,overview:[district.scene,details.scene],data:manifest,stream,loader,renderer,camera,probes,small,
    currentView:()=>source?.detailView || shotId,
    aheadOnRoute:metres=>walker.aheadOnRoute(metres),
    redraw:geometryChanged,
    onQuality(value) {streetQuality=value;syncLayers();},
    onFrontReady() {
      if (requiredLayers.every(key=>layers.get(key)?.value)) events.onFrontReady?.();
    },
  });
  const walker=walking(camera,canvas,document.getElementById("walk-pad"),ground,paths,{
    redraw, onInteraction() { hasWalked=true; events.onInteraction(); },
    onTour:events.onTour, onDistance:events.onDistance,
  });
  function updateControls() {
    controls.enabled=active && mode==="orbit";
    walker.setEnabled(active && mode==="walk");
  }
  let streetPeriod="";
  // Sample the sign, glazing and stone in the registered images. The church
  // pan has diffuse daylight; the winter serving window faces the low sun.
  const ziliLight={
    "zili-shopfronts":{offset:[24,42,-29],sky:"#f6f7fa",ground:"#d1cdca",sun:"#f4f2ef",fill:3.2,key:2,exposure:1.29},
    "noodle-corner":{offset:[23,39,31],sky:"#f6f7fa",ground:"#c9b9a5",sun:"#fff0d8",fill:2.6,key:3.5,exposure:1.32},
  };
  function lighting(id) {
    night=Boolean(source.night);
    const cafe=id==="cube-cafe" || id==="cube-terrace";
    const spring=manyiAppearance(id)==="spring";
    const manyi=id.startsWith("manyi-"), opening=manyi && manyiAppearance(id)==="opening";
    requiredLayers=[];
    if (night) requiredLayers.push("night");
    if (id==="district-overview" || id==="manyi-near-aerial") requiredLayers.push("overview");
    if (spring || manyi) requiredLayers.push(spring ? "bakery-spring-sky" : opening ? "manyi-opening-sky" : "manyi-trading-sky");
    for (const key of requiredLayers) loadLayer(key);
    syncLayers();
    scene.backgroundRotation.y=manyi || spring ? 0 : 1.19;
    scene.backgroundIntensity=night || manyi || spring ? 1 : 1.16;
    scene.environmentIntensity=night ? .09 : spring ? .37 : .54;
    scene.fog.color.set(night ? "#353944" : "#bfc6cc");
    scene.fog.near=id==="district-overview" ? 730 : night ? 33 : 190;
    scene.fog.far=id==="district-overview" ? 2150 : night ? 230 : 1120;
    hemi.intensity=manyi ? 1.36 : night ? .24 : spring ? .93 : 1.1;
    hemi.color.set(cafe ? "#cadff2" : "#f2f3ff");
    hemi.groundColor.set(cafe ? "#929fa5" : "#b6a893");
    sunOffset.set(...(spring ? [-26,34,38] : cafe ? [32,34,-36] : [26,65,-11]));
    sun.color.set(opening ? "#ffe9d4" : manyi ? "#f1f4f7" : "#fff2df");
    sun.intensity=manyi ? (opening ? 2.17 : 1.67) : night ? .12 : 2.05;
    sun.castShadow=!night;
    renderer.toneMappingExposure=night ? 1.26 : opening ? 1.14 : 1.06;
    const daylight=ziliLight[source.detailView || id];
    if (daylight) {
      hemi.color.set(daylight.sky);hemi.groundColor.set(daylight.ground);
      hemi.intensity=daylight.fill;
      sunOffset.set(...daylight.offset);sun.color.set(daylight.sun);sun.intensity=daylight.key;
      renderer.toneMappingExposure=daylight.exposure;
    }
    if (isStreetFilm(id) && !night) {
      hemi.color.set("#eef2f4");hemi.groundColor.set("#b9b9b7");
      hemi.intensity=2.25;sun.color.set("#f6f7f8");sun.intensity=.72;
    }
    nightLights.visible=night;
    const lamp=shopLights[id.split("-")[0]];
    shop.intensity=lamp ? (spring ? 3.4 : lamp[2]) : 0;
    if (lamp) { shop.position.fromArray(lamp[0]);shop.color.set(lamp[1]); }
  }
  function projection() {
    if (!source) return;
    const aspect=camera.aspect;
    const factor=Math.max(1,source.aspect/aspect);
    const referenceFov=Math.min(Math.max(91,source.fov),2*MathUtils.radToDeg(Math.atan(Math.tan(MathUtils.degToRad(source.fov/2))*factor)));
    camera.fov=MathUtils.lerp(referenceFov,aspect<1 ? 72 : 61,walkLens);
    const [x,y]=source.shift, scale=Math.min(1,aspect/source.aspect);
    camera.setViewOffset(aspect,1,x*aspect*scale*(1-walkLens),-y*aspect*scale*(1-walkLens),aspect,1);
  }
  function resize() {
    const {width,height}=host.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width,height,false);
    camera.aspect=width/height;
    projection(); redraw();
  }
  function manyiAppearance(id) {
    return cameraSet.views[id]?.appearance ||
      (["manyi-wide","manyi-ground","manyi-near-junction"].includes(id) ? "opening" : "trading");
  }
  function setPeriod(period) {
    streetPeriod=period;
    const streetFurniture=manifest.manyiObstacles?.[period] || [];
    const viewFurniture=manifest.viewDetails?.[source.detailView || shotId]?.obstacles || [];
    ground.setObstacles([...streetFurniture,...viewFurniture],period==="spring");
    lighting(shotId);
    shadowCenter.setScalar(Infinity);
  }
  function setShot(id,reset=false,startingWalk=false) {
    if (shotId===id && !reset) return;
    source=cameraSet.views[id];
    if (!source) return;
    shotId=id;
    walker.cancelTour();walker.clear();walker.resetDistance();
    hasWalked=false;walkLens=0;
    setPeriod(manyiAppearance(id));
    const [x,y,z]=source.eye;
    const support=ground.landing(x,z);
    mode=id==="district-overview" || !support || y-ground.sample(...support)>3.65 ? "orbit" : "walk";
    // Flush any residual orbit/pan damping before applying the registered pose.
    controls.autoRotate=false;controls.enableDamping=false;controls.update();
    controls.minDistance=id==="district-overview" ? 18 : .38;
    controls.maxDistance=id==="district-overview" ? 1120 : 250;
    // Keep the measured upward angle under awnings and at the church towers.
    controls.maxPolarAngle=id==="district-overview" ? Math.PI*.54 : Math.PI*.94;
    camera.position.fromArray(source.eye);
    camera.up.fromArray(source.up || [0,1,0]);
    controls.target.fromArray(source.target);
    controls.update();
    controls.enableDamping=true;
    walker.readPose();updateControls();projection();
    shadowCenter.setScalar(Infinity);
    events.onNavigation(mode);
    if (!startingWalk)
      blocks.update(camera.position,id==="district-overview",streetPeriod,source.target,id==="manyi-near-aerial");
    previous=undefined;
    redraw();
  }
  function setNavigation(next) {
    if (mode===next || shotId==="district-overview" && next==="walk") return;
    walker.cancelTour();
    controls.autoRotate=false;
    if (next==="orbit") {
      camera.getWorldDirection(direction);
      const radius=hasWalked ? 4 : Math.max(.7,camera.position.distanceTo(controls.target));
      controls.target.copy(camera.position).addScaledVector(direction,radius);
      controls.update();
    } else {
      walker.readPose();
      if (!walker.land()) {
        camera.position.fromArray(source.eye);
        controls.target.fromArray(source.target);
        controls.update();
        walker.readPose();
        if (!walker.land()) { redraw(); return; }
      }
    }
    mode=next;updateControls();events.onNavigation(mode);redraw();
  }
  const direction=new Vector3();
  function updateSunShadow(moving) {
    const eye=camera.position;
    const gap=eye.distanceToSquared(shadowCenter);
    const walkingTouch=small && moving && hasWalked && mode==="walk";
    // The 76 m shadow map gives the same 32 m of guaranteed coverage around
    // the viewer while the eye moves up to 6 m from the light's centre.
    let refresh=!night && gap>36;
    if (!night && walkingTouch && gap>shadowPollDistanceSq && !refresh) {
      if (shadowFence) {
        refresh=shadowGL.clientWaitSync(shadowFence,0,0)!==shadowGL.TIMEOUT_EXPIRED;
      } else {
        shadowFence=shadowGL.fenceSync(shadowGL.SYNC_GPU_COMMANDS_COMPLETE,0);
        if (shadowFence) shadowGL.flush();
      }
    }
    if (shadowFence && (refresh || !walkingTouch || night || gap<=shadowPollDistanceSq)) {
      shadowGL.deleteSync(shadowFence);shadowFence=null;
    }
    if (refresh) {
      shadowCenter.copy(eye);
      if (walkingTouch) {
        const next=walker.aheadOnRoute(4.5);
        const dx=next ? next[0]-eye.x : eye.x-lastShadowEye.x;
        const dz=next ? next[1]-eye.z : eye.z-lastShadowEye.z;
        const distance=Math.hypot(dx,dz);
        if (distance>.0001 && (next || distance<1)) {
          const lead=next ? Math.min(4.5,distance) : 4.5;
          shadowCenter.x+=dx*lead/distance;shadowCenter.z+=dz*lead/distance;
        }
      }
      sun.target.position.copy(shadowCenter);
      sun.position.copy(shadowCenter).add(sunOffset);
      sun.target.updateMatrixWorld();sun.updateMatrixWorld();
      renderer.shadowMap.needsUpdate=true;
    }
    lastShadowEye.copy(eye);
  }

  function draw(time) {
    frame=0;
    if (!active) return;
    const delta=previous===undefined ? 1/60 : Math.min((time-previous)/1000,.09);
    previous=time;
    const moving=mode==="walk" && walker.tick(delta);
    if (hasWalked && walkLens<1) {
      walkLens=Math.min(1,walkLens+delta*3.5);
      projection();
      if (walkLens<1) redraw();
    }
    if (mode==="orbit") controls.update(delta);
    if (hasWalked && mode==="walk" && manyiAppearance(shotId)!=="spring" && !night) {
      // The current Red Star Road walk is also reachable on foot from Manyi.
      // Keep the dated comparison at its registered camera until departure.
      const dx=camera.position.x+92.469,dz=camera.position.z+11.855;
      const u=-.83494*dx-.55034*dz,v=-.55034*dx+.83494*dz;
      if (streetPeriod!=="spring" && u>-16 && u<8 && v> -16.5 && v<.15 &&
          Math.hypot(camera.position.x-source.eye[0],camera.position.z-source.eye[2])>2.5)
        setPeriod("spring");
      else if (streetPeriod==="spring" && (u< -21 || u>12 || v< -20 || v>4))
        setPeriod(manyiAppearance(shotId));
    }
    const atShot=!hasWalked && Math.hypot(camera.position.x-source.eye[0],camera.position.z-source.eye[2])<2;
    blocks.update(camera.position,shotId==="district-overview",streetPeriod,atShot ? source.target : null,
                  shotId==="manyi-near-aerial",moving || walker.looking() || controls.autoRotate);
    updateSunShadow(moving);
    renderer.render(scene,camera);
    if (moving || controls.autoRotate) redraw();
    else if (!frame) previous=undefined;
  }
  host.append(canvas);
  canvas.addEventListener("pointerdown",()=>canvas.focus({preventScroll:true}));
  controls.addEventListener("start",events.onInteraction);
  controls.addEventListener("change",redraw);
  new ResizeObserver(resize).observe(host);
  setShot(events.initialShot);resize();
  return {
    focus:()=>canvas.focus({preventScroll:true}),setShot,setNavigation,
    setActive(value) {
      if (value===active) return;
      active=value;previous=undefined;updateControls();
      if (value) redraw();
    },
    setOrbit(value) {
      if (value) setNavigation("orbit");
      controls.autoRotate=value && mode==="orbit";
      redraw();
    },
    toggleTour(name,shot) {
      if (shot) setShot(shot,false,true);
      setNavigation("walk");
      hasWalked=true;
      walker.toggleTour(name);
      // The dated photograph can be across the street from the first footstep.
      // Begin streaming and pacing uploads at the actual departure.
      if (shot) blocks.update(camera.position,false,streetPeriod,null,false,true);
      redraw();
    },
  };
}
