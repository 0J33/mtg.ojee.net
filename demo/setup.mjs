// Demo fixture for the 3d table: registers alice … hank (password
// "password123") and gives each a 99+1 commander deck with real Scryfall
// cards (DFCs, tokens, lands, auras). Run against the demo server:
//   node demo/setup.mjs http://localhost:5003
const API = (process.argv[2] || 'http://localhost:5003') + '/api';
const USERS = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gina', 'hank'];

const DECKS = {
    green: {
        commander: 'Omnath, Locus of Mana',
        cards: ['Llanowar Elves', 'Elvish Mystic', 'Cultivate', "Kodama's Reach", 'Rampant Growth', 'Craterhoof Behemoth',
            'Avenger of Zendikar', 'Beast Within', 'Eternal Witness', 'Sylvan Library', 'Rancor', 'Garruk Wildspeaker',
            'Delver of Secrets', 'Huntmaster of the Fells', 'Sol Ring', 'Arcane Signet', 'Lightning Greaves', 'Swords to Plowshares'],
        basics: { Forest: 36 },
    },
    blue: {
        commander: 'Talrand, Sky Summoner',
        cards: ['Counterspell', 'Brainstorm', 'Ponder', 'Preordain', 'Opt', 'Delver of Secrets', 'Cyclonic Rift', 'Rhystic Study',
            'Mystic Remora', 'Snapcaster Mage', 'Thing in the Ice', 'Pongify', 'Rapid Hybridization', 'Sol Ring', 'Arcane Signet',
            'Jace, the Mind Sculptor', 'Pacifism', 'Lightning Bolt'],
        basics: { Island: 36 },
    },
};

async function collection(names) {
    const out = [];
    for (let i = 0; i < names.length; i += 70) {
        const r = await fetch('https://api.scryfall.com/cards/collection', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'mtg-ojee-demo/1.0', Accept: 'application/json' },
            body: JSON.stringify({ identifiers: names.slice(i, i + 70).map(name => ({ name })) }),
        });
        const j = await r.json();
        out.push(...(j.data || []));
    }
    return new Map(out.map(c => [c.name.split(' // ')[0] === c.name ? c.name : c.name, c]).concat(out.map(c => [c.name.split(' // ')[0], c])));
}

function entry(c, quantity = 1) {
    const front = c.image_uris || c.card_faces?.[0]?.image_uris || {};
    const back = c.card_faces?.[1]?.image_uris;
    return {
        scryfallId: c.id, name: c.name, quantity,
        imageUri: front.normal || null, backImageUri: back?.normal || null,
        manaCost: c.mana_cost || c.card_faces?.[0]?.mana_cost || '', typeLine: c.type_line || '',
        oracleText: c.oracle_text || c.card_faces?.map(f => f.oracle_text).join('\n//\n') || '',
        power: c.power || c.card_faces?.[0]?.power || '', toughness: c.toughness || c.card_faces?.[0]?.toughness || '',
        colors: c.colors || c.card_faces?.[0]?.colors || [], layout: c.layout || 'normal',
        keywords: c.keywords || [],
    };
}

async function main() {
    const all = new Set();
    for (const d of Object.values(DECKS)) { all.add(d.commander); d.cards.forEach(n => all.add(n)); Object.keys(d.basics).forEach(n => all.add(n)); }
    all.add('Saproling'); all.add('Elemental');
    const cards = await collection([...all]);
    for (const [i, u] of USERS.entries()) {
        let r = await fetch(`${API}/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'password123' }) });
        if (r.status >= 400) r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'password123' }) });
        const cookie = r.headers.get('set-cookie');
        const existing = await (await fetch(`${API}/decks`, { headers: { Cookie: cookie } })).json();
        if (existing.decks?.length) { console.log(u, 'already has decks'); continue; }
        for (const [key, d] of Object.entries(DECKS)) {
            const main = d.cards.map(n => cards.get(n)).filter(Boolean).map(c => entry(c, 1));
            const filler = 99 - main.length - Object.values(d.basics).reduce((a, b) => a + b, 0);
            for (const [b, q] of Object.entries(d.basics)) main.push(entry(cards.get(b), q + Math.max(0, filler)));
            const deck = {
                name: key === 'green' ? 'Omnath Ramp' : 'Talrand Spells', format: 'commander',
                commanders: [entry(cards.get(d.commander), 1)], mainboard: main, sideboard: [], companions: [],
                tokens: ['Saproling', 'Elemental'].map(n => cards.get(n)).filter(Boolean).map(c => entry(c, 1)),
            };
            const res = await fetch(`${API}/decks`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(deck) });
            console.log(u, deck.name, res.status);
        }
        void i;
    }
}
main().catch(e => { console.error(e); process.exit(1); });
