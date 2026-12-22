import {slots} from '../matepad-overview-cards@local/grid.js';

let runs = 0;
for (const [width, height, scale] of [[1280, 520, 1], [800, 970, 1], [2560, 1040, 2], [1600, 1940, 2]]) {
    for (let n = 0; n <= 32; n++) {
        const cards = Array.from({length: n}, (_, i) => ({
            boundingBox: {width: 1280 - (i % 4) * 350, height: 800 - (i % 3) * 335},
        }));
        const result = slots(cards, {x1: 5, y1: 6, get_width: () => width, get_height: () => height}, scale);
        if (result.length !== n)
            throw Error('missing slots');
        const row = new Map();
        for (const [x, y, w, h, card] of result) {
            const r = Math.round(y + h / 2);
            row.set(r, (row.get(r) ?? 0) + 1);
            if (x < 5 || y < 6 || x + w > width + 5 || y + h > height + 6 ||
                Math.abs(w / h - card.boundingBox.width / card.boundingBox.height) > 1e-6 ||
                w > width / 2 || w <= 0)
                throw Error('invalid geometry');
            for (const [xx, yy, ww, hh, other] of result) {
                if (card !== other && x < xx + ww && x + w > xx && y < yy + hh && y + h > yy)
                    throw Error('overlap');
            }
        }
        const cols = Math.max(...row.values());
        if (n >= 4 && (width >= height ? cols < 3 || cols > 4 : cols < 2 || cols > 3))
            throw Error('wrong column count');
        runs++;
    }
}
print('PASS ' + runs + ' grid cases');
