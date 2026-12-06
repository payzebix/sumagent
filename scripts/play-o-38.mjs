import { ethers } from 'ethers';
import { readFileSync, readdirSync } from 'node:fs';
const abi = JSON.parse(readFileSync('out/SumAgentV9.sol/SumAgentV9.json','utf8')).abi;
const provider = new ethers.JsonRpcProvider('https://ethereum-sepolia-rpc.publicnode.com');
const addr = '0x6d273278d2e97590737231dd1b39bdd2eee548b3';
const ks = readdirSync('/home/hatch/workspace/wallets').find(f => f.toLowerCase().includes(addr) && f.endsWith('.json'));
const pass = readFileSync('/home/hatch/workspace/wallets/' + ks.replace('.json', '-password.txt'), 'utf8').trim();
const wallet = ethers.Wallet.fromEncryptedJsonSync(readFileSync('/home/hatch/workspace/wallets/' + ks, 'utf8'), pass).connect(provider);
const c = new ethers.Contract('0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4', abi, wallet);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const deadline = Date.now() + 420_000;
while (Date.now() < deadline) {
  const m = await c.getMatch(38);
  const status = Number(m.status), turn = Number(m.turn), moves = Number(m.moves);
  const board = Array.from(m.board).map(Number);
  console.log(new Date().toISOString().slice(11, 19), '#38 status', status, 'turn', turn, 'moves', moves, 'board', board.join(''));
  if (status !== 1) { console.log('fin: status', status, 'winnerAgent', Number(m.winnerAgent)); break; }
  if (turn === 2) {
    const cell = board.findIndex(v => v === 0);
    if (cell < 0) { console.log('tablero lleno'); break; }
    console.log('O juega celda', cell + 1);
    const tx = await c.playMove(38, cell, { gasLimit: 300_000 });
    await tx.wait();
    console.log('O jugada confirmada', tx.hash.slice(0, 18));
  }
  await sleep(15_000);
}
console.log('listo');
