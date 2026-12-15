import type { Detection } from './tracker';
import { suppressOverlaps } from './tracker';

export async function loadModel(file:File,labels:Array<Detection['label']>,size:number,confidence:number) {
  if(!labels.includes('PET')||!labels.includes('AL'))throw new Error('The class list must include PET and AL in the actual model class order.');
  const ort=await import('onnxruntime-web');
  ort.env.wasm.numThreads=1;
  ort.env.wasm.wasmPaths='/ort/';
  const bytes=await file.arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
  const engine=await ort.InferenceSession.create(bytes,{executionProviders:['wasm']});
  const canvas=document.createElement('canvas'); canvas.width=size;canvas.height=size;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if(!ctx)throw new Error('Canvas unavailable.');
  function decode(output:Float32Array,dims:readonly number[],scale=1,padX=0,padY=0,width=size,height=size){
    const expected=labels.length+4, channelsFirst=dims[1]===expected;
    if(dims.length!==3||dims[0]!==1||(!channelsFirst&&dims[2]!==expected)||dims[1]===dims[2])
      throw new Error('Unsupported output tensor. Export a raw Ultralytics detection ONNX model with NMS disabled and verify the class list.');
    const anchors=channelsFirst?dims[2]:dims[1], at=(c:number,i:number)=>output[channelsFirst?c*anchors+i:i*expected+c];
    const boxes:Detection[]=[];
    for(let i=0;i<anchors;i++){
      let label=0;for(let c=1;c<labels.length;c++)if(at(c+4,i)>at(label+4,i))label=c;
      const score=at(label+4,i);
      if(!Number.isFinite(score)||score<confidence||score>1)continue;
      const w=at(2,i)/(scale*width),h=at(3,i)/(scale*height);
      if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)continue;
      const x=(at(0,i)-padX)/(scale*width)-w/2,y=(at(1,i)-padY)/(scale*height)-h/2;
      if(!Number.isFinite(x)||!Number.isFinite(y)||x+w<=0||y+h<=0||x>=1||y>=1)continue;
      boxes.push({x,y,width:w,height:h,confidence:score,label:labels[label]});
    }
    return suppressOverlaps(boxes);
  }
  const area=size*size;
  const run=async(data:Float32Array)=>{
    const input=new ort.Tensor('float32',data,[1,3,size,size]);
    const results=await engine.run({[engine.inputNames[0]]:input});
    const output=results[engine.outputNames[0]];
    if(!(output.data instanceof Float32Array))throw new Error('The ONNX output must use float32.');
    return output;
  };
  const probe=await run(new Float32Array(area*3).fill(114/255));
  decode(probe.data as Float32Array,probe.dims);probe.dispose();
  return {hash, release:()=>engine.release(),async detect(video:HTMLVideoElement) {
    const width=video.videoWidth,height=video.videoHeight;
    const scale=Math.min(size/width,size/height),dw=Math.round(width*scale),dh=Math.round(height*scale);
    const x=Math.floor((size-dw)/2),y=Math.floor((size-dh)/2);
    ctx.fillStyle='#727272';ctx.fillRect(0,0,size,size);ctx.drawImage(video,x,y,dw,dh);
    const rgba=ctx.getImageData(0,0,size,size).data, data=new Float32Array(area*3);
    for(let i=0;i<area;i++){data[i]=rgba[i*4]/255;data[i+area]=rgba[i*4+1]/255;data[i+area*2]=rgba[i*4+2]/255;}
    const output=await run(data);
    try{return decode(output.data as Float32Array,output.dims,scale,x,y,width,height);}
    finally{output.dispose();}
  }};
}
