import { uuidv4, uuidv7 } from './ids';

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('ids', () => {
  it('mints a UUIDv7 that embeds the millisecond timestamp', () => {
    const id = uuidv7(0x0190_1234_5678, (bytes) => bytes.fill(0xff));
    expect(id).toMatch(V7);
    expect(id.startsWith('01901234-5678-7fff-bfff-')).toBe(true);
  });

  it('uses crypto randomness by default and differs between calls', () => {
    const first = uuidv7();
    const second = uuidv7();
    expect(first).toMatch(V7);
    expect(first).not.toBe(second);
  });

  it('orders v7 ids by time', () => {
    expect(uuidv7(1000) < uuidv7(2000)).toBe(true);
  });

  it('clamps a negative clock to zero', () => {
    expect(uuidv7(-5, (bytes) => bytes.fill(0)).startsWith('00000000-0000-7000-8000')).toBe(true);
  });

  it('mints a UUIDv4 client id', () => {
    expect(uuidv4()).toMatch(V4);
    expect(uuidv4((bytes) => bytes.fill(0))).toBe('00000000-0000-4000-8000-000000000000');
  });
});
