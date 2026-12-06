import { Camera, EquirectangularReflectionMapping, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
  Object3D, Scene, Source, SRGBColorSpace, TextureLoader, WebGLRenderTarget } from "three";

// Street bitmaps never change pixels. A glTF clone changes its UV matrix, but
// Three's Texture.copy also marks the underlying image dirty. Repeated 2048px
// uploads and mipmap generation otherwise stall unrelated draws further along the road.
class StreetImage extends Source {
  set needsUpdate(value) {
    if (value && this.version===0) super.needsUpdate=true;
  }
}

export function staticStreetModel(group) {
  group.updateMatrixWorld(true);
  group.traverse(obj=>{obj.matrixAutoUpdate=false;obj.matrixWorldAutoUpdate=false;});
  return group;
}

// glTF quantisation can give each block a different UV transform. Share image
// sources before the loader clones texture transforms, never by material name.
export function shareStreetTextures(loader, anisotropy) {
  const cache = new Map();
  // A transformed glTF texture keeps its original image alive. Let an unused
  // street's decoded images go when its last material leaves the geometry cache.
  const originals = new WeakMap();
  loader.register(parser => ({
    name: "SharedStreetImages",
    loadTexture(index) {
      const def = parser.json.textures[index];
      const uri = parser.json.images[def.source]?.uri;
      if (!uri) return null;
      const sampler=parser.json.samplers?.[def.sampler] || {};
      const key = new URL(uri,new URL(parser.options.path,document.baseURI)).href + "/" +
        [sampler.magFilter,sampler.minFilter,sampler.wrapS,sampler.wrapT].join(",");
      const cached=cache.get(key);
      if (cached?.pending) return cached.pending;
      const shared=cached?.ref.deref();
      if (shared) return Promise.resolve(shared);
      const pending=parser.loadTexture(index).then(texture => {
        if (!texture) throw new Error("街景材质读取失败 " + uri);
        texture.source=new StreetImage(texture.image);
        texture.needsUpdate=true;
        texture.anisotropy=anisotropy;
        originals.set(texture.source,texture);
        if (typeof WeakRef!=="undefined") cache.set(key,{ref:new WeakRef(texture)});
        return texture;
      }).catch(error => { cache.delete(key); throw error; });
      cache.set(key,{pending});
      return pending;
    },
  }));
}

export function streetBlocks({scene, overview, data, stream, loader, renderer, camera, redraw,
                             onQuality, onFrontReady, probes, small, currentView, aheadOnRoute}) {
  const low = new Map(), outer=[];
  let mixedCells=null;
  for (const group of overview) {
    group.traverse(object => {
      const match = /^walk@([^@]+)@/.exec(object.name);
      if (!match) {
        if (object.name.startsWith("outer@")) outer.push(object);
        return;
      }
      const key = match[1]+".glb";
      if (!low.has(key)) low.set(key, []);
      low.get(key).push(object);
    });
  }
  const cache = new Map(), errors = new Map(), inflight = new Map();
  const treeTemplates = new Map();
  const reflections = new Map();
  const probeNames=new Map(Object.entries(probes).flatMap(([key,record])=>record.materials.map(name=>[name,key])));
  const parts=new Map(stream.parts.map(part=>[part.file,part]));
  function setOverviewCells(cells) {
    if (cells===mixedCells || cells && mixedCells && cells.size===mixedCells.size &&
        [...cells].every(cell=>mixedCells.has(cell))) return;
    mixedCells=cells;
    for (const [file,objects] of low) {
      const visible=!cache.get(file)?.parent && (!cells || cells.has(parts.get(file)?.cell));
      for (const object of objects) object.visible=visible;
    }
    for (const object of outer) object.visible=!cells;
  }
  const districts=new Map();
  for (const part of parts.values()) {
    const [cx,cz]=part.cell.split("_").map(Number);
    districts.set(part.cell,{x:cx*data.size,z:cz*data.size,size:data.size});
  }
  const sightlines=(stream.sightlines || []).map(line=>({...line,files:stream.parts.filter(part=>
    line.points.some(([px,pz])=>distance(part,px,pz)===0)).map(part=>part.file)}));
  for (const part of parts.values()) part.trees=[];
  for (const row of data.trees) {
    const part=stream.parts.find(p=>p.cell===row[0]+"_"+row[1] && row[3]>=p.x &&
      row[3]<p.x+p.size && row[5]>=p.z && row[5]<p.z+p.size);
    if (part) part.trees.push(row);
  }
  const phases={opening:["opening","beforeSpring"],trading:["trading","autumn","beforeSpring"],spring:["trading","spring"]};
  const enter=small ? 32 : 42, leave=enter+10, lookAhead=small ? 9 : 12;
  let wanted=new Map(), nearParts=new Set(), required=new Set(), activePhases=new Map(), front=new Set();
  let appearance="", lastQuality, closeFlowers=false, lastOverview,lastAerial=false, lastViewDetails;
  const datedMaterials=new Set(Object.values(data.viewDetails || {}).flatMap(view=>view.hiddenMaterials || []));
  let hiddenMaterials=new Set();
  let lastX=Infinity, lastZ=Infinity, x=0, z=0, nextRetry=0;
  let inMotion=false;
  const afterPaint=()=>new Promise(resolve=>document.hidden ? setTimeout(resolve,16) :
    requestAnimationFrame(()=>setTimeout(resolve,0)));
  const gl=renderer.getContext();
  async function yieldUploads() {
    if (!inMotion) return afterPaint();
    // Pace background transfers against actual GPU progress. A zero timeout
    // only polls the fence; camera input and street rendering keep running.
    const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
    if (!fence) return afterPaint();
    try {
      gl.flush();
      do { await afterPaint(); }
      while (inMotion && gl.clientWaitSync(fence,0,0)===gl.TIMEOUT_EXPIRED);
    } finally { gl.deleteSync(fence); }
  }

  // compileAsync prepares programs, but Three ordinarily leaves vertex and
  // index buffers on the CPU until a mesh first enters the viewing/shadow frustum.
  // A zero-index submission to a private 1px target uploads those same buffers.
  const uploadScene=new Scene(), uploadCamera=new Camera(), uploadMaterial=new MeshBasicMaterial();
  const uploadTarget=new WebGLRenderTarget(1,1,{depthBuffer:false});
  const uploaded=new WeakSet(), holders=[];
  function uploadBatch(geometries) {
    const previous=renderer.getRenderTarget(), ranges=[];
    const autoReset=renderer.info.autoReset, shadowUpdate=renderer.shadowMap.needsUpdate;
    const {calls,triangles,lines,points}=renderer.info.render;
    try {
      for (const [i,geometry] of geometries.entries()) {
        if (!holders[i]) {holders[i]=new Mesh(undefined,uploadMaterial);holders[i].frustumCulled=false;}
        const mesh=holders[i];
        mesh.geometry=geometry;uploadScene.add(mesh);
        ranges.push(geometry.drawRange.count);geometry.drawRange.count=0;
      }
      renderer.info.autoReset=false;
      renderer.setRenderTarget(uploadTarget);
      renderer.render(uploadScene,uploadCamera);
      for (const geometry of geometries) uploaded.add(geometry);
    } finally {
      geometries.forEach((geometry,i)=>{geometry.drawRange.count=ranges[i];holders[i].geometry=null;});
      uploadScene.clear();
      renderer.setRenderTarget(previous);
      renderer.shadowMap.needsUpdate=shadowUpdate;
      renderer.info.autoReset=autoReset;
      Object.assign(renderer.info.render,{calls,triangles,lines,points});
    }
  }
  async function warmGeometry(group,file) {
    const geometries=new Set();
    group.traverse(obj=>{if (obj.isMesh && !uploaded.has(obj.geometry)) geometries.add(obj.geometry);});
    // Three uploads the full InterleavedBuffer once for all its attributes.
    const buffers=new Set();
    let batch=[], bytes=0;
    for (const geometry of geometries) {
      if (file && !wanted.has(file)) return;
      if (uploaded.has(geometry)) continue;
      const attributes=new Set(Object.values(geometry.attributes).map(attr=>attr.data || attr));
      if (geometry.index) attributes.add(geometry.index);
      let size=0;
      for (const attr of attributes) if (!buffers.has(attr)) size+=attr.array.byteLength;
      const limit=(inMotion ? (small ? 2 : 3) : (small ? 4 : 8))*1048576;
      if (batch.length && (bytes+size>limit || batch.length>=(inMotion ? 12 : 24))) {
        uploadBatch(batch);batch=[];bytes=0;
        await yieldUploads();
        if (!wanted.has(file)) return;
      }
      for (const attr of attributes) buffers.add(attr);
      batch.push(geometry);bytes+=size;
    }
    if (batch.length) {
      uploadBatch(batch);
      if (inMotion) await yieldUploads();
    }
  }

  async function bindReflections(group) {
    const panes=new Map();
    group.traverse(obj=>{
      const material=obj.material;
      const probe=probeNames.get(material?.name);
      if (probe) panes.set(material,probe);
    });
    await Promise.all([...panes].map(async ([material,probe])=>{
      if (!reflections.has(probe)) {
        reflections.set(probe,new TextureLoader().loadAsync("assets/surfaces/reflection-"+probe+".jpg")
          .then(map=>{map.colorSpace=SRGBColorSpace;map.mapping=EquirectangularReflectionMapping;return map;})
          .catch(error=>{reflections.delete(probe);throw error;}));
      }
      material.envMap=await reflections.get(probe);
      material.envMapIntensity=1.15;
      if (material.envMap) {
        // These nearly flat shop panes resolve windows and opposite eaves. The
        // prefiltered lighting probe alone loses them on a dark tinted pane.
        // Offset the reflected ray from the probe to the actual point on the
        // façade, so adjacent bays don't show the same patch of the street.
        const cafe=probe==="terrace";
        const store=material.name.startsWith("Street glass ");
        const position=probes[probe].origin.map(n=>n.toFixed(3)).join(",");
        const photographed=material.name==="Test2Cube photographed reflections";
        material.onBeforeCompile=shader=>{
          shader.uniforms.streetImage={value:material.envMap};
          shader.vertexShader="varying vec3 vStreetWorld;\n"+shader.vertexShader.replace(
            "#include <project_vertex>","#include <project_vertex>\n vStreetWorld=(modelMatrix*vec4(transformed,1.0)).xyz;");
          shader.fragmentShader="uniform sampler2D streetImage;\nvarying vec3 vStreetWorld;\n"+shader.fragmentShader.replace(
            "#include <opaque_fragment>",`
              vec3 outward=inverseTransformDirection(normal,viewMatrix);
              vec3 ray=reflect(normalize(vStreetWorld-cameraPosition),outward);
              vec3 origin=vec3(${position});
              vec3 corrected=normalize(ray+(vStreetWorld-origin)/${probes[probe].distance.toFixed(1)});
              vec2 uvStreet=vec2(atan(corrected.z,corrected.x)*0.159154943+0.5,asin(clamp(corrected.y,-1.0,1.0))*0.318309886+0.5);
              vec3 frontage=texture2D(streetImage,uvStreet).rgb*vec3(0.49,0.62,0.68);
              float incidence=1.0-abs(dot(normalize(cameraPosition-vStreetWorld),outward));
              outgoingLight=mix(outgoingLight,frontage,${cafe ? ".50" : ".53"}+.17*incidence*incidence);
              ${store ? "diffuseColor.a=max(opacity,0.24+0.46*incidence*incidence);" : ""}
              ${photographed ? "vec4 evidence=texture2D(map,vMapUv); outgoingLight=mix(outgoingLight,evidence.rgb*1.28,evidence.a*.64); diffuseColor.a=opacity;" : ""}
              #include <opaque_fragment>`);
        };
        material.customProgramCacheKey=()=>"street-glass/"+probe+"/"+store+"/"+photographed;
      }
      material.needsUpdate=true;
    }));
  }

  const unused=[];
  let draining=false;
  async function disposeUnused() {
    if (draining) return;
    draining=true;
    try {
      while (unused.length) {
        await afterPaint();
        const start=performance.now();
        for (let n=0;unused.length && n<24 && performance.now()-start<2;n++) unused.pop().dispose();
      }
    } finally {draining=false;}
  }
  function release(group) {
    const materials=new Set(), geometries=new Set();
    group.traverse(obj=>{
      if (obj.isInstancedMesh) unused.push(obj);
      if (!obj.isMesh || obj.userData.sharedStreetTree) return;
      geometries.add(obj.geometry);
      materials.add(obj.material);
    });
    const textures=new Set();
    for (const material of materials) {
      for (const map of [material.map,material.normalMap,material.roughnessMap,material.metalnessMap]) {
        if (map && (!map.repeat.equals({x:1,y:1}) || map.offset.lengthSq()>0)) textures.add(map);
      }
    }
    unused.push(...textures,...materials,...geometries);
    disposeUnused();
  }

  function template(file) {
    if (!treeTemplates.has(file)) {
      const promise=loader.loadAsync("assets/blocks/"+file).then(asset=>{
        asset.scene.updateMatrixWorld(true);
        return asset.scene;
      }).catch(error=>{treeTemplates.delete(file);throw error;});
      treeTemplates.set(file,promise);
    }
    return treeTemplates.get(file);
  }

  async function addTrees(group, roots) {
    const clusters=new Map();
    for (const row of roots) {
      const key=[row[2],Math.floor(row[3]/18),Math.floor(row[5]/18)].join("/");
      if (!clusters.has(key)) clusters.set(key,[]);
      clusters.get(key).push(row);
    }
    const transform=new Object3D(), matrix=new Matrix4();
    for (const rows of clusters.values()) {
      const species=rows[0][2];
      const center=rows.reduce((p,r)=>[p[0]+r[3]/rows.length,p[1]+r[5]/rows.length],[0,0]);
      const trees={center,layers:[]};
      for (const file of [data.treeModels[species],stream.treeMid[species]]) {
        const source=await template(file), layer=new Group();
        source.traverse(obj=>{
          if (!obj.isMesh) return;
          const copies=new InstancedMesh(obj.geometry,obj.material,rows.length);
          copies.userData.sharedStreetTree=true;
          rows.forEach(([, , , px,py,pz,angle,sx,sy,sz],i)=>{
            transform.position.set(px,py,pz);transform.rotation.y=angle;transform.scale.set(sx,sy,sz);
            transform.updateMatrix();
            copies.setMatrixAt(i,matrix.multiplyMatrices(transform.matrix,obj.matrixWorld));
          });
          copies.castShadow=copies.receiveShadow=true;
          copies.computeBoundingSphere();
          group.userData.treeBytes+=copies.instanceMatrix.array.byteLength;
          layer.add(copies);
        });
        group.add(layer);trees.layers.push(layer);
      }
      group.userData.treeClusters.push(trees);
    }
  }

  function updateDetail(group) {
    for (const mesh of group.userData.datedMeshes) mesh.visible=!hiddenMaterials.has(mesh.material.name);
    for (const mesh of group.userData.closePetals) mesh.visible=closeFlowers;
    for (const tree of group.userData.treeClusters) {
      const distance=Math.hypot(x-tree.center[0],z-tree.center[1]);
      const full=distance<(small ? 19 : 27)+(tree.layers[0].visible ? 5 : 0);
      tree.layers[0].visible=full;
      tree.layers[1].visible=!full;
    }
  }

  const warmed=new WeakSet();
  async function prepare(group,file) {
    group.userData.datedMeshes=[];
    group.userData.closePetals=[];
    group.userData.treeClusters=[];
    group.userData.treeBytes=0;
    const textures=new Set(), arrays=new Set();
    group.traverse(obj=>{
      if (!obj.isMesh) return;
      const mat=obj.material;
      if (datedMaterials.has(mat.name)) group.userData.datedMeshes.push(obj);
      if (mat.name==="Manyi close petal folds") group.userData.closePetals.push(obj);
      obj.castShadow=!mat.transparent;obj.receiveShadow=true;
      for (const tex of [mat.map,mat.normalMap,mat.roughnessMap,mat.metalnessMap])
        if (tex && !warmed.has(tex)) textures.add(tex);
      for (const attribute of [obj.geometry.index,...Object.values(obj.geometry.attributes),obj.instanceMatrix]) {
        const array=attribute?.data?.array || attribute?.array;
        if (array) arrays.add(array.buffer);
      }
    });
    await bindReflections(group);
    const part=parts.get(file);
    if (part) await addTrees(group,part.trees);
    staticStreetModel(group);
    // A new glass shader can otherwise block the first visible frame on the
    // driver's link step. Compile against the same lights, fog and environment.
    const shaders=renderer.compileAsync(group,camera,scene);
    // Filter a street reflection, upload geometry and upload large maps on
    // separate frames when the visitor is walking through the next block.
    if (inMotion) await yieldUploads();
    const buffers=warmGeometry(group,file);
    if (inMotion) await buffers;
    // Even cache hits can refer to different quantised UV transforms. Initialise
    // the actual material maps; Three shares GPU storage by Source and sampler.
    let start=performance.now(), count=0;
    for (const map of textures) {
      if (!wanted.has(file)) break;
      renderer.initTexture(map);
      warmed.add(map);count++;
      const pace=inMotion;
      const large=pace && map.image?.width*map.image?.height>=1048576;
      if (large || count>=(pace ? 2 : 4) || performance.now()-start>=3) {
        await yieldUploads();start=performance.now();count=0;
      }
    }
    if (count && inMotion) await yieldUploads();
    group.userData.bytes=[...arrays].reduce((total,b)=>total+b.byteLength,group.userData.treeBytes);
    updateDetail(group);
    await Promise.all([shaders,buffers]);
  }

  function quality() {
    for (const file of required) if (!cache.has(file) && errors.has(file)) return "fallback";
    for (const file of required) if (!cache.has(file)) return "loading";
    return "ready";
  }
  function display() {
    const complete=new Set();
    for (const [cell,files] of activePhases)
      if (files.every(file=>cache.has(file))) complete.add(cell);
    let changed=false;
    for (const [file,group] of cache) {
      const job=wanted.get(file);
      // A date change replaces the shop dressing. Keep already visible street
      // walls and paving in place while the new layer is decoded and uploaded.
      const keepStreet=!!group.parent && parts.has(file);
      const visible=!!job && required.has(file) && (complete.has(job.cell) || keepStreet);
      if (visible===!!group.parent) continue;
      if (visible) {
        updateDetail(group);scene.add(group);
      } else scene.remove(group);
      for (const obj of low.get(file) || []) obj.visible=!visible && (!mixedCells || mixedCells.has(job?.cell ?? parts.get(file)?.cell));
      changed=true;
    }
    if (changed) redraw();
    const state=quality();
    if (state!==lastQuality || lastAerial && changed) {lastQuality=state;onQuality(state);}
    if (front.size && [...front].every(file=>cache.get(file)?.parent && complete.has(parts.get(file).cell))) onFrontReady();
  }
  function trim() {
    // Evict the oldest inactive geometry first; compressed transfer size badly
    // underestimates decoded vertex/index memory. Active walking data stays pinned.
    const inactive=[...cache].filter(([file])=>!wanted.has(file));
    let bytes=inactive.reduce((sum,[,g])=>sum+g.userData.bytes,0);
    let count=inactive.length;
    for (const [file,group] of inactive) {
      if (count<=8 && bytes<=(small ? 24 : 48)*1048576) break;
      bytes-=group.userData.bytes;count--;
      cache.delete(file);release(group);
    }
  }
  async function loadFile(file) {
    let group;
    try {
      const signal=inflight.get(file).signal;
      const url=new URL("assets/blocks/"+file,document.baseURI);
      const response=await fetch(url,{signal});
      if (!response.ok) throw Error(file+" HTTP "+response.status);
      const bytes=await response.arrayBuffer();
      if (signal.aborted) return;
      group=(await loader.parseAsync(bytes,new URL(".",url).href)).scene;
      if (signal.aborted || !wanted.has(file)) return;
      await prepare(group,file);
      if (signal.aborted || !wanted.has(file)) return;
      cache.set(file,group);group=null;
      errors.delete(file);
      display();trim();
    } catch (error) {
      if (inflight.get(file).signal.aborted) return;
      errors.set(file,performance.now()+4000);
      console.warn("街景细节读取失败",file,error);
      display();
    } finally {
      if (group) release(group);
      inflight.delete(file);
      pump();
    }
  }
  function pump() {
    clearTimeout(nextRetry);
    let earliest=Infinity;
    const foreground=lastTarget && [...wanted.values()].some(job=>job.priority<0 && !cache.has(job.file) && !errors.has(job.file));
    for (const {file,priority} of wanted.values()) {
      if (inflight.size>=(small || inMotion ? 1 : 2)) break;
      if (foreground && priority>=0) continue;
      if (cache.has(file) || inflight.has(file)) continue;
      const retry=errors.get(file);
      if (retry>performance.now()) {earliest=Math.min(earliest,retry);continue;}
      inflight.set(file,new AbortController());
      loadFile(file);
    }
    if (Number.isFinite(earliest)) nextRetry=setTimeout(pump,Math.max(1,earliest-performance.now()));
  }
  function distance(part,px,pz) {
    return Math.hypot(Math.max(part.x-px,px-part.x-part.size,0),Math.max(part.z-pz,pz-part.z-part.size,0));
  }
  let lastTarget;
  function update(position, overviewMode=false, period=appearance, target=null, aerial=false, moving=false) {
    x=position.x;z=position.z;inMotion=moving;
    const flower=data.manyiFlowerCenter;
    const close=!!flower && !overviewMode && Math.hypot(x-flower[0],position.y-flower[1],z-flower[2])<(closeFlowers?13.5:12);
    const dx=x-lastX,dz=z-lastZ,step=Math.hypot(dx,dz);
    const viewDetails=data.viewDetails?.[currentView?.()];
    if (step<.8 && overviewMode===lastOverview && aerial===lastAerial && appearance===period && close===closeFlowers && lastTarget===target && viewDetails===lastViewDetails) return;
    closeFlowers=close;appearance=period;
    if (viewDetails!==lastViewDetails) hiddenMaterials=new Set(viewDetails?.hiddenMaterials);
    const ahead=step>=.8 && step<4 && !overviewMode;
    // A guided walk follows its actual bend and stops at its last point.
    // Extending the last heading on Zili Road warmed an unused 1.9 MiB block.
    const preview=ahead ? (aheadOnRoute?.(lookAhead) || [x+lookAhead*dx/step,z+lookAhead*dz/step]) : null;
    lastX=x;lastZ=z;lastOverview=overviewMode;lastTarget=target;lastAerial=aerial;lastViewDetails=viewDetails;
    const jobs=[], next=new Set(), needed=new Set(), phaseFiles=new Map();
    const closest=new Map();
    const visibleEnds=new Set();
    for (const line of sightlines) {
      line.active=(!line.shot || line.shot===currentView?.()) &&
        Math.hypot(x-line.from[0],z-line.from[1])<line.radius+(line.active ? 8 : 0);
      if (line.active) for (const file of line.files) visibleEnds.add(file);
    }
    front=new Set();
    if (!overviewMode) for (const part of parts.values()) {
      const d=distance(part,x,z);
      const subject=target && distance(part,target[0],target[2])===0;
      const foreground=d===0 || subject;
      const keep=visibleEnds.has(part.file) || (aerial ? distance(districts.get(part.cell),x,z)<54 :
        foreground || d<(nearParts.has(part.file) ? leave : enter));
      if (!keep && !(preview && distance(part,preview[0],preview[1])<enter)) continue;
      const priority=foreground ? -100 : (keep ? 0 : 1000)+d;
      jobs.push({file:part.file,cell:part.cell,priority:foreground ? priority-.2 : priority});
      if (!keep) continue;
      if (foreground && !aerial) front.add(part.file);
      closest.set(part.cell,Math.min(closest.get(part.cell)??Infinity,priority));
      next.add(part.file);needed.add(part.file);
      if (!phaseFiles.has(part.cell)) {
        const files=(phases[period] || []).map(date=>data.manyiAppearances?.[part.cell]?.[date]).filter(Boolean);
        const viewFiles=viewDetails?.blocks?.[part.cell];
        if (viewFiles) files.push(...viewFiles);
        phaseFiles.set(part.cell,files);
        for (const file of files) needed.add(file);
      }
    }
    for (const [cell,files] of phaseFiles) {
      for (const file of files) jobs.push({file,cell,priority:closest.get(cell)-.1});
    }
    nearParts=next;required=needed;activePhases=phaseFiles;
    jobs.sort((a,b)=>a.priority-b.priority);
    wanted=new Map(jobs.map(job=>[job.file,job]));
    for (const [file,request] of inflight) if (!wanted.has(file)) request.abort();
    for (const file of wanted.keys()) {
      const group=cache.get(file);
      if (!group) continue;
      cache.delete(file);cache.set(file,group);
      if (group.parent) updateDetail(group);
    }
    display();trim();pump();
  }
  return {update,setOverviewCells, settled:()=>quality()==="ready",
    activeCells:()=>[...new Set([...nearParts].filter(f=>cache.get(f)?.parent).map(f=>parts.get(f).cell))]};
}
