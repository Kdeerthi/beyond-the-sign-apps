import { readdir, mkdir, copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const require=createRequire(import.meta.url);
const source=dirname(require.resolve('onnxruntime-web'));
const destination=new URL('../public/ort/',import.meta.url);
await mkdir(destination,{recursive:true});
for(const file of await readdir(source)){
  if(/^ort-wasm-simd-threaded\.(wasm|mjs)$/.test(file))await copyFile(join(source,file),new URL(file,destination));
}
