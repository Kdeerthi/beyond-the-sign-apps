export type Material='PET'|'AL';
export type Detection={x:number;y:number;width:number;height:number;confidence:number;label:Material|'Other'};
export type Event={id:number;time:number;material:Material};
type Track={id:number;box:Detection;last:number;lastX:number;lastY:number;dx:number;dy:number;firstY:number;seen:number;pet:number;al:number;other:number;counted:boolean};
export class DisposalTracker {
  private tracks:Track[]=[];
  private nextId=1;
  readonly events:Event[]=[];
  constructor(private line: number, private direction:'down'|'up') {}
  update(boxes:Detection[], time:number) {
    this.tracks=this.tracks.filter(t=>time-t.last<.85);
    const pairs=this.tracks.flatMap(t=>boxes.map((b,index)=>{
      const elapsed=Math.min(.25,time-t.last);
      const centerX=b.x+b.width/2, centerY=b.y+b.height/2;
      return {t,index,distance:Math.hypot(centerX-(t.lastX+t.dx*elapsed),centerY-(t.lastY+t.dy*elapsed))};
    })).filter(p=>p.distance<.19).sort((a,b)=>a.distance-b.distance);
    const observed=new Set<number>(), used=new Set<number>();
    const direction=this.direction==='down'?1:-1;
    for(const {t,index} of pairs){
      if(observed.has(t.id)||used.has(index))continue;
      const b=boxes[index], x=b.x+b.width/2, y=b.y+b.height/2;
      const dt=Math.max(.015,time-t.last);
      t.dx=(x-t.lastX)/dt;t.dy=(y-t.lastY)/dt;t.box=b;t.last=time;t.lastX=x;t.lastY=y;t.seen++;
      t.pet+=b.label==='PET'?b.confidence:0;
      t.al+=b.label==='AL'?b.confidence:0;
      t.other+=b.label==='Other'?b.confidence:0;
      observed.add(t.id);used.add(index);
      if(!t.counted&&t.seen>=3&&(this.line-t.firstY)*direction>=.015&&(y-this.line)*direction>=.015){
        t.counted=true;
        if(Math.max(t.pet,t.al)>t.other){
          this.events.push({id:t.id,time,material:t.pet>=t.al?'PET':'AL'});
        }
      }
    }
    boxes.forEach((b,index)=>{
      if(used.has(index))return;
      const x=b.x+b.width/2,y=b.y+b.height/2;
      this.tracks.push({id:this.nextId++,box:b,last:time,lastX:x,lastY:y,dx:0,dy:0,firstY:y,seen:1,
        pet:b.label==='PET'?b.confidence:0,al:b.label==='AL'?b.confidence:0,other:b.label==='Other'?b.confidence:0,counted:false});
    });
    return boxes;
  }
}

export function pilotMetrics(truePositive:number,falsePositive:number,falseNegative:number) {
  const actual=truePositive+falseNegative, predicted=truePositive+falsePositive;
  const precision=predicted?truePositive/predicted:null, recall=actual?truePositive/actual:null,
    countError=actual?Math.abs(predicted-actual)/actual:null;
  return {precision,recall,countError,passes:precision!==null&&recall!==null&&countError!==null&&precision>=.85&&recall>=.85&&countError<=.15};
}
export function suppressOverlaps(boxes:Detection[],threshold=.45) {
  const accepted:Detection[]=[];
  for(const box of boxes.sort((a,b)=>b.confidence-a.confidence)){
    if(accepted.some(b=>{
      const w=Math.max(0,Math.min(b.x+b.width,box.x+box.width)-Math.max(b.x,box.x));
      const h=Math.max(0,Math.min(b.y+b.height,box.y+box.height)-Math.max(b.y,box.y));
      return w*h/(b.width*b.height+box.width*box.height-w*h)>threshold;
    }))continue;
    accepted.push(box);
    if(accepted.length>=100)break;
  }
  return accepted;
}
