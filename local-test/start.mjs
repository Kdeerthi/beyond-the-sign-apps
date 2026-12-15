// Isolated PostgreSQL for local synthetic testing only. It listens on 127.0.0.1, keeps its data in ./pgdata
// and applies ../schema.sql. The apps use the Neon serverless driver, which speaks PostgreSQL over WebSocket,
// so this also runs a small WebSocket-to-TCP relay for them (see LOCAL_PG_PROXY in shared/server.ts).
import EmbeddedPostgres from 'embedded-postgres';
import { WebSocketServer } from 'ws';
import { connect } from 'node:net';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const pgPort=54329, relayPort=54330, dataDir=new URL('./pgdata/',import.meta.url).pathname;
const pg=new EmbeddedPostgres({databaseDir:dataDir,user:'bts_test',password:'bts_test_local',port:pgPort,persistent:true,
  onLog:()=>{},onError:m=>console.error(String(m))});
const fresh=!existsSync(dataDir+'PG_VERSION');
if(fresh)await pg.initialise();
await pg.start();
if(fresh)await pg.createDatabase('bts_test');
const client=pg.getPgClient('bts_test');
await client.connect();
await client.query(await readFile(new URL('../schema.sql',import.meta.url),'utf8'));
await client.end();

const relay=new WebSocketServer({host:'127.0.0.1',port:relayPort});
relay.on('connection',socket=>{
  const db=connect(pgPort,'127.0.0.1');
  socket.on('message',data=>db.write(data));
  db.on('data',data=>socket.send(data));
  socket.on('close',()=>db.destroy());db.on('close',()=>socket.close());
  socket.on('error',()=>db.destroy());db.on('error',()=>socket.close());
});
console.log(`Test database ready: PostgreSQL on 127.0.0.1:${pgPort}, WebSocket relay on 127.0.0.1:${relayPort}`);
const stop=async()=>{relay.close();await pg.stop();process.exit(0);};
process.on('SIGINT',stop);process.on('SIGTERM',stop);
