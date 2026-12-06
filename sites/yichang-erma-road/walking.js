import { MathUtils, Vector3 } from "three";

const EYE_HEIGHT = 1.62;
const speed = 1.65;
const moveKeys = new Map([["KeyW",[0,1]],["ArrowUp",[0,1]],["KeyS",[0,-1]],["ArrowDown",[0,-1]],
  ["KeyA",[-1,0]],["ArrowLeft",[-1,0]],["KeyD",[1,0]],["ArrowRight",[1,0]]]);

async function groundGrid(meta, packed) {
  if (packed && typeof DecompressionStream!=="undefined") {
    try {
      const response=await fetch(packed);
      if (!response.ok) throw Error("HTTP "+response.status);
      const buffer=await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
      const [width,height,side,count]=new Uint32Array(buffer,0,4);
      const columns=Math.ceil(width/side), pages=columns*Math.ceil(height/side);
      const samples=count*side*side, start=16+pages*4;
      if (side!==32 || start+samples*2+samples/8!==buffer.byteLength) throw Error("地面栅格尺寸有误");
      const directory=new Uint32Array(buffer,16,pages);
      const heights=new Uint16Array(buffer,start,samples), valid=new Uint8Array(buffer,start+samples*2);
      return (x,z)=>{
        const col=Math.round((x-meta.origin[0])/meta.step),row=Math.round((z-meta.origin[1])/meta.step);
        if (col<0 || col>=width || row<0 || row>=height) return null;
        const page=directory[(row>>5)*columns+(col>>5)];
        if (!page) return null;
        const i=(page-1)*1024+(row&31)*32+(col&31);
        return valid[i>>3] & (1<<(i&7)) ? heights[i]/100-100 : null;
      };
    } catch (error) {console.warn("改用原始步行高度图",error);}
  }
  const image = new Image();
  image.src = meta.image;
  await image.decode();
  const surface = document.createElement("canvas");
  const width=image.width,height=image.height;
  surface.width=width;
  surface.height=height;
  const ctx=surface.getContext("2d");
  ctx.drawImage(image,0,0);
  const bytes=ctx.getImageData(0,0,width,height).data;
  surface.width=surface.height=0;
  return (x,z)=>{
    const col=Math.round((x-meta.origin[0])/meta.step), row=Math.round((z-meta.origin[1])/meta.step);
    if (col<0 || col>=width || row<0 || row>=height) return null;
    const offset=(row*width+col)*4;
    if (bytes[offset+3]===0 || bytes[offset+2]!==255) return null;
    return (bytes[offset]*256+bytes[offset+1])/100-100;
  };
}

export async function readGround(meta, springMeta, packed) {
  const [base,spring]=await Promise.all([groundGrid(meta,packed),springMeta && groundGrid(springMeta)]);
  let obstacles=[], useSpring=false;
  function sample(x,z) {
    for (const [cx,cz,ux,uz,width,depth] of obstacles) {
      const dx=x-cx,dz=z-cz;
      if (Math.abs(dx*ux+dz*uz)<width/2+.16 && Math.abs(dz*ux-dx*uz)<depth/2+.16) return null;
    }
    return (useSpring && spring ? spring(x,z) : null) ?? base(x,z);
  }
  function landing(x,z) {
    if (sample(x,z)!==null) return [x,z];
    for (let r=meta.step; r<=4; r+=meta.step) {
      const steps=Math.ceil(2*Math.PI*r/meta.step);
      for (let j=0;j<steps;j++) {
        const theta=2*Math.PI*j/steps;
        const u=x+r*Math.cos(theta),v=z+r*Math.sin(theta);
        if (sample(u,v)!==null) return [u,v];
      }
    }
    return null;
  }
  return { sample,landing,setObstacles(next,may=false) { obstacles=next; useSpring=may; } };
}

export function walking(camera, canvas, pad, ground, paths, hooks) {
  const keys=new Set();
  const input={x:0,y:0};
  const dir=new Vector3();
  let enabled=false, grounded=false, yaw=0, pitch=0;
  let drag=null, thumb=null, tour=null, distance=0, stopped=false;
  let arrivalPoint=null;
  let ahead=0, foot=0, travelled=0;
  let glance=0, tilt=0;
  const routes={};
  for (const [name,path] of Object.entries(paths)) {
    const points=Array.isArray(path) ? path : path.points;
    const lengths=[0];
    for (let i=1;i<points.length;i++) {
      lengths.push(lengths[i-1]+Math.hypot(points[i][0]-points[i-1][0],points[i][1]-points[i-1][1]));
    }
    routes[name]={points,lengths,length:lengths.at(-1),stops:path.stops || [],landmarks:path.landmarks || []};
  }

  function look() {
    camera.rotation.order="YXZ";
    camera.rotation.set(pitch,yaw,0,"YXZ");
  }
  function readPose() {
    camera.getWorldDirection(dir);
    yaw=Math.atan2(-dir.x,-dir.z);
    pitch=Math.asin(MathUtils.clamp(dir.y,-1,1));
    grounded=false;
  }
  function land() {
    if (grounded) return true;
    const point=ground.landing(camera.position.x,camera.position.z);
    if (!point) return false;
    foot=ground.sample(...point);
    camera.position.set(point[0],foot+EYE_HEIGHT,point[1]);
    grounded=true;
    return true;
  }
  function cancelTour(finished=false) {
    arrivalPoint=finished && tour ? routes[tour].points.at(-1) : null;
    if (tour) {
      tour=null;
      stopped=false;
      hooks.onTour(null,finished);
    }
  }
  function manual() {
    cancelTour();
    hooks.onInteraction();
    hooks.redraw();
  }
  function move(dx,dz,dt) {
    if (!land()) return;
    // Small substeps prevent tunnelling on slow frames and with a mouse wheel.
    const count=Math.max(1,Math.ceil(Math.hypot(dx,dz)/.095));
    for (let i=0;i<count;i++) {
      const x=camera.position.x,z=camera.position.z;
      const u=x+dx/count,v=z+dz/count;
      const candidates=[[u,v],[u,z],[x,v]];
      for (const [nx,nz] of candidates) {
        if (nx===x && nz===z) continue;
        const h=ground.sample(nx,nz);
        if (h===null || Math.abs(h-foot)>.32) continue;
        travelled+=Math.hypot(nx-x,nz-z);
        camera.position.x=nx;
        camera.position.z=nz;
        foot=h;
        break;
      }
    }
    hooks.onDistance(travelled);
    camera.position.y=MathUtils.damp(camera.position.y,foot+EYE_HEIGHT,14,dt);
  }
  function at(route,s) {
    const d=MathUtils.clamp(s,0,route.length);
    let i=1;
    while (i<route.lengths.length-1 && route.lengths[i]<d) i++;
    const alpha=(d-route.lengths[i-1])/(route.lengths[i]-route.lengths[i-1] || 1);
    return route.points[i].map((v,k)=>MathUtils.lerp(route.points[i-1][k],v,alpha));
  }
  function guidePose(dt,first=false) {
    const route=routes[tour],now=at(route,distance);
    const front=at(route,Math.min(distance+2.5,route.length));
    const behind=at(route,Math.max(0,distance-.8));
    const h=ground.sample(...now);
    if (h===null) { cancelTour(); return; }
    foot=h;
    camera.position.x=now[0];
    camera.position.z=now[1];
    camera.position.y=first ? h+EYE_HEIGHT : MathUtils.damp(camera.position.y,h+EYE_HEIGHT,12,dt);
    const dx=front[0]-behind[0], dz=front[1]-behind[1];
    let aim=Math.atan2(-dx,-dz);
    let pitchTarget=.055;
    if (tour==="manyi" && distance<39) {
      // Look obliquely along the seven bays, then turn back towards the flower
      // display and inscription on the fitted corner. Keep the turn on the shop side.
      const inward=MathUtils.smoothstep(distance,10,19)*.38;
      const length=Math.hypot(dx,dz) || 1;
      aim=Math.atan2(-dx/length-.731*inward,-dz/length-.683*inward);
      const corner=Math.atan2(now[0]+100.2,now[1]+14.22);
      const weight=MathUtils.smoothstep(distance,27,33)*(1-MathUtils.smoothstep(distance,34,39));
      aim+=Math.atan2(Math.sin(corner-aim),Math.cos(corner-aim))*weight;
      pitchTarget=.22;
    } else if (route.landmarks.length) {
      for (const landmark of route.landmarks) {
        const offset=distance-route.lengths[landmark.index];
        if (offset < -15 || offset > 9) continue;
        const weight=MathUtils.smoothstep(offset,-15,-4)*(1-MathUtils.smoothstep(offset,2,9));
        const [x,y,z]=landmark.target;
        const bearing=Math.atan2(now[0]-x,now[1]-z);
        aim+=Math.atan2(Math.sin(bearing-aim),Math.cos(bearing-aim))*weight;
        const elevation=Math.atan2(y-camera.position.y,Math.hypot(x-now[0],z-now[1]));
        pitchTarget=MathUtils.lerp(pitchTarget,elevation,weight);
      }
    } else if (tour==="postal" && distance>route.length-11) {
      // From inside the lane, turn back to the gate and the documented wall.
      const gate=Math.atan2(now[0]+66.5,now[1]-91.5);
      aim+=MathUtils.euclideanModulo(gate-aim,2*Math.PI)*
           MathUtils.smoothstep(distance,route.length-11,route.length-2);
    }
    aim+=glance;
    pitchTarget=MathUtils.clamp(pitchTarget+tilt,-1.23,1.3);
    const change=Math.atan2(Math.sin(aim-yaw),Math.cos(aim-yaw));
    yaw=first ? aim : yaw+change*(1-Math.exp(-dt*4));
    pitch=first ? .045 : MathUtils.damp(pitch,pitchTarget,4,dt);
    travelled=distance;
    const stop=route.stops.findLast(s=>distance>=route.lengths[s.index]);
    hooks.onDistance(travelled,route.length,stop?.name);
    look();
    grounded=true;
  }
  function clear() {
    keys.clear(); ahead=0; drag=null; thumb=null;
    input.x=input.y=0;
    pad.style.removeProperty("--jx"); pad.style.removeProperty("--jy");
  }
  function tick(dt) {
    if (!enabled) return false;
    if (tour && !stopped) {
      distance=Math.min(routes[tour].length,distance+dt*1.55);
      const end=distance===routes[tour].length;
      guidePose(dt);
      if (end) cancelTour(true);
      return true;
    }
    let x=input.x,y=input.y;
    for (const code of keys) { const [a,b]=moveKeys.get(code); x+=a; y+=b; }
    const n=Math.max(1,Math.hypot(x,y));
    const wheel=Math.sign(ahead)*Math.min(Math.abs(ahead),dt*3.4);
    ahead-=wheel;
    if (!x && !y && !wheel) {
      if (grounded && Math.abs(camera.position.y-foot-EYE_HEIGHT)>.002) {
        camera.position.y=MathUtils.damp(camera.position.y,foot+EYE_HEIGHT,14,dt);
        return true;
      }
      return false;
    }
    const forward=y/n*speed*dt+wheel, side=x/n*speed*dt;
    move(-Math.sin(yaw)*forward+Math.cos(yaw)*side,-Math.cos(yaw)*forward-Math.sin(yaw)*side,dt);
    return true;
  }

  canvas.addEventListener("pointerdown",e=>{
    if (!enabled || e.button!==0 || drag) return;
    canvas.focus({preventScroll:true});
    drag={id:e.pointerId,x:e.clientX,y:e.clientY};
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove",e=>{
    if (!enabled || drag?.id!==e.pointerId) return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if (!dx && !dy) return;
    const sensitivity=2.1/Math.max(320,Math.min(canvas.clientWidth,canvas.clientHeight));
    if (tour) {
      glance-=dx*sensitivity;
      tilt=MathUtils.clamp(tilt-dy*sensitivity,-1.27,1.25);
      hooks.redraw();
    } else manual();
    yaw-=dx*sensitivity;
    pitch=MathUtils.clamp(pitch-dy*sensitivity,-1.23,1.3);
    drag.x=e.clientX; drag.y=e.clientY;
    look();
  });
  canvas.addEventListener("lostpointercapture",()=>{drag=null;hooks.redraw();});
  canvas.addEventListener("keydown",e=>{
    if (!enabled || !moveKeys.has(e.code) || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    e.preventDefault();
    if (!keys.has(e.code)) { keys.add(e.code); manual(); }
  });
  canvas.addEventListener("keyup",e=>keys.delete(e.code));
  canvas.addEventListener("wheel",e=>{
    if (!enabled) return;
    e.preventDefault();
    ahead=MathUtils.clamp(ahead-e.deltaY*(e.deltaMode === 1 ? .065 : .008),-1.6,1.6);
    manual();
  },{passive:false});
  function stick(e) {
    const r=pad.getBoundingClientRect(),radius=r.width*.32;
    const x=(e.clientX-r.left-r.width/2)/radius,y=(r.top+r.height/2-e.clientY)/radius;
    const length=Math.max(1,Math.hypot(x,y));
    input.x=x/length;input.y=y/length;
    pad.style.setProperty("--jx",input.x*radius+"px");
    pad.style.setProperty("--jy",-input.y*radius+"px");
    hooks.redraw();
  }
  pad.addEventListener("pointerdown",e=>{
    if (!enabled || thumb!==null) return;
    e.preventDefault(); manual(); thumb=e.pointerId; pad.setPointerCapture(thumb);stick(e);
  });
  pad.addEventListener("pointermove",e=>{if (e.pointerId===thumb) stick(e);});
  pad.addEventListener("lostpointercapture",()=>{thumb=null; input.x=input.y=0;pad.style.removeProperty("--jx");pad.style.removeProperty("--jy");});
  canvas.addEventListener("blur",clear);
  window.addEventListener("blur",clear);
  return {
    tick, readPose, land, cancelTour, clear, looking:()=>enabled && !!drag,
    aheadOnRoute(metres) {return tour ? at(routes[tour],distance+metres) : arrivalPoint;},
    resetDistance() { travelled=0; hooks.onDistance(0); },
    setEnabled(value) { enabled=value; if (!value) clear(); },
    toggleTour(name) {
      if (tour===name) stopped=!stopped;
      else { clear(); tour=name; stopped=false; distance=0; glance=tilt=0; guidePose(0,true); }
      hooks.onTour(tour ? (stopped?"paused":"playing") : null);
      hooks.redraw();
    },
  };
}
