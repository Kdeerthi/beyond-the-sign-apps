import { z } from 'zod';

export const phases = ['Before', 'After'] as const;
export const conditions = ['No Sign', 'With Sign'] as const;
export const stations = ['Station 1', 'Station 2'] as const;
export const sites = ['Walton Arts Center', 'Bentonville High School', 'The Jones Center'] as const;
export const photoTypes = ['Bin', 'Tarp'] as const;
export const dateSchema = z.iso.date();
export const sessionSchema = z.object({date: dateSchema, site: z.enum(sites)});
export const collectionSchema = sessionSchema.extend({
  phase: z.enum(phases), condition: z.enum(conditions), station: z.enum(stations),
});
export type Session = z.infer<typeof sessionSchema>;
export type Collection = z.infer<typeof collectionSchema>;
export const sessionKey = (s: Session) => JSON.stringify([s.date, s.site]);
export const collectionKey = (s: Collection) => JSON.stringify([s.date,s.site,s.phase,s.condition,s.station]);
export const photoSlots = phases.flatMap(phase => photoTypes.flatMap(type => conditions.map(condition => ({phase,type,condition}))));
export const photoKey = (c: Collection, type: string) => JSON.stringify([collectionKey(c),type]);

export const weights = [
  ['W','Recycling bag as found'], ['PET','Drained PET bottles'], ['AL','Drained aluminum cans'],
  ['FI','Food'], ['BG','Plastic bags and wrap'], ['OR','Other recyclables'], ['OT','Other trash'],
  ['TR','Closed trash bag'],
] as const;
export const liquids = [['LQP','PET bottles'],['LQA','Aluminum cans'],['LQO','Other containers']] as const;
export const massSchema = z.number().finite().nonnegative().max(1e8);
const count = z.number().int().nonnegative().max(1e7);
const bucket = z.object({tare:massSchema, gross:massSchema, brix:massSchema.nullable()}).refine(
  b => b.gross >= b.tare && (b.gross === b.tare ? b.brix === null : b.brix !== null),
  'Enter valid tare and gross weights and °Brix when there is liquid.',
);
const auditFields = z.object({
  W:massSchema, PET:massSchema, AL:massSchema, FI:massSchema, BG:massSchema, OR:massSchema, OT:massSchema, TR:massSchema,
  petCount:count, alCount:count,LQP:bucket,LQA:bucket,LQO:bucket,
  adultSupervisor:z.string().trim().min(1).max(200), sorters:z.string().trim().min(1).max(300),
  sortMinutes:massSchema, paperRecord:z.string().trim().min(1).max(250), notes:z.string().max(4000),
  unclear:z.string().max(4000), likelyCause:z.enum(['Spilled drink','Food or food container','Recycling and trash bagged together','Wrong item placed in recycling','Unclear']),
  mainType:z.enum(['Liquid and food','Plastic bags and wrap','Other recyclables','Other trash','None','Unclear']),
  collectorSeverity:z.enum(['a little','some','a lot','none','unclear']),
});
export const auditInput = z.discriminatedUnion('outcome',[
  z.object({outcome:z.literal('measured'), measurements:auditFields}),
  z.object({outcome:z.literal('unsafe'), incident:z.string().trim().min(1).max(4000)}),
]);
export type AuditInput = z.infer<typeof auditInput>;
export const correctionSchema = z.object({
  aiPet:count,aiAl:count, missedPet:count,missedAl:count,falsePet:count,falseAl:count,petToAl:count,alToPet:count,
}).refine(c => c.falsePet+c.petToAl<=c.aiPet && c.falseAl+c.alToPet<=c.aiAl,
  'False positives and misclassifications exceed the AI count.');
export type Corrections = z.infer<typeof correctionSchema>;
export const verified = (c: Corrections) => ({
  pet:c.aiPet+c.missedPet-c.falsePet-c.petToAl+c.alToPet,
  al:c.aiAl+c.missedAl-c.falseAl-c.alToPet+c.petToAl,
});
export function rate(n:number|null, d:number|null) { return n === null || d === null || d <= 0 ? null : n/d; }
export function metrics(audit?:AuditInput, trash?:Corrections) {
  if (audit?.outcome !== 'measured') return null;
  const a = audit.measurements;
  const petLiquid = a.LQP.gross-a.LQP.tare, alLiquid = a.LQA.gross-a.LQA.tare, otherLiquid = a.LQO.gross-a.LQO.tare;
  const liquid = petLiquid+alLiquid+otherLiquid;
  const dry = a.FI+a.BG+a.OR+a.OT;
  const v = trash && verified(trash);
  const petLostWeight = v ? (v.pet === 0 ? 0 : a.petCount === 0 ? null : v.pet*a.PET/a.petCount) : null;
  const alLostWeight = v ? (v.al === 0 ? 0 : a.alCount === 0 ? null : v.al*a.AL/a.alCount) : null;
  const lostWeight=petLostWeight!==null&&alLostWeight!==null?petLostWeight+alLostWeight:null;
  return {
    captureCombined:v ? rate(a.petCount+a.alCount,a.petCount+a.alCount+v.pet+v.al) : null,
    capturePet:v ? rate(a.petCount,a.petCount+v.pet) : null,
    captureAl:v ? rate(a.alCount,a.alCount+v.al) : null,
    captureWeight:lostWeight===null?null:rate(a.PET+a.AL,a.PET+a.AL+lostWeight),
    totalContaminationGrams:liquid+dry, contamination:rate(liquid+dry,a.W), contaminationWithoutLiquid:rate(dry,a.W-liquid),
    contaminationWithoutOtherRecyclables:rate(liquid+dry-a.OR,a.W),
    shares:Object.fromEntries(Object.entries({LQP:petLiquid,LQA:alLiquid,LQO:otherLiquid,FI:a.FI,BG:a.BG,OR:a.OR,OT:a.OT}).map(([k,n])=>[k,rate(n,liquid+dry)])),
    bottleCanLiquidShare:rate(petLiquid+alLiquid,a.W), liquidPerBottle:rate(petLiquid,a.petCount), liquidPerCan:rate(alLiquid,a.alCount),
    purity:rate(a.PET+a.AL,a.W), purityAfterDraining:rate(a.PET+a.AL,a.W-petLiquid-alLiquid),
    petFraction:rate(a.PET,a.PET+petLiquid), alMoisture:rate(alLiquid,a.AL+alLiquid),
    targetShare:lostWeight===null?null:rate(a.PET+a.AL+lostWeight,a.W+a.TR),
    lostCount:v ? v.pet+v.al : null, lostWeight, lostWeightShare:rate(lostWeight,a.TR),
  };
}
export const ratings = ['1','2','3','4','5','Unable to Determine'] as const;
export const ratingControls = z.enum(ratings);
export function eligibleReviewers(authorized:string[], ...excluded:string[][]) {
  const canonical = (s:string) => s.trim().toLowerCase();
  const omit = new Set(excluded.flat().map(canonical));
  return [...new Set(authorized.map(canonical))].filter(s => !omit.has(s));
}
