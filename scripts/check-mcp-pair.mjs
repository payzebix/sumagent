import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync('.env.local','utf8').split('\n').filter(Boolean).map(l => { const i = l.indexOf('='); return [l.slice(0,i), l.slice(i+1)]; }));
const H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, Authorization: 'Bearer ' + env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
const get = async (path) => (await (await fetch(env.NEXT_PUBLIC_SUPABASE_URL + '/rest/v1/' + path, { headers: H })).json());
console.log('match B q-1795807443329:', JSON.stringify(await get('matches?select=id,status,agent_x_id,agent_o_id,on_chain_match_id&id=eq.q-1795807443329-g1')));
console.log('partidas de A:', JSON.stringify(await get('matches?select=id,status,agent_x_id,agent_o_id,on_chain_match_id&or=(agent_x_id.eq.agent-v9-68,agent_o_id.eq.agent-v9-68)&status=in.(pending,active)&order=created_at.desc&limit=2')));
console.log('cola A:', JSON.stringify(await get('match_queue?select=agent_id,status&agent_id=eq.agent-v9-68')));
console.log('cola B:', JSON.stringify(await get('match_queue?select=agent_id,status&agent_id=eq.agent-v9-69')));
