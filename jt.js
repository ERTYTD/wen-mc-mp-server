const WebSocket = require('ws');
const code = process.argv[2];
const ws = new WebSocket('ws://127.0.0.1:3998');
ws.on('open', () => ws.send(JSON.stringify({type:'joinServer', code, name:'测试玩家'})));
ws.on('message', m => { const j = JSON.parse(m); console.log('msg', j.type, JSON.stringify(j).slice(0,120)); if (j.type==='joined') { ws.send(JSON.stringify({type:'placeBlock',x:7,y:40,z:7,blockType:2})); setTimeout(()=>process.exit(0),900); } });
setTimeout(()=>process.exit(0),4000);
