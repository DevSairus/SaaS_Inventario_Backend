// Solicitar demo del sitio público: validación y descarte de bots.
const { cleanRequest, validNit, createDemoRequest } = require('../services/landing/demoRequest.service');

const ok = { nombre: 'Carlos Ramírez', negocio: 'Taller El Motor', email: 'Carlos@Taller.com', consent: true };

describe('demoRequest', () => {
  test('NIT con dígito de verificación', () => {
    expect(validNit('9001234567')).toBe(false);
    expect(validNit('9001234568')).toBe(true); // 900123456-8
  });

  test('limpia y separa el NIT del DV', () => {
    const r = cleanRequest({ ...ok, nit: '900.123.456-8', telefono: '300 123 4567', cargo: '  Gerente ' });
    expect(r).toMatchObject({ email: 'carlos@taller.com', nit: '900123456', nitDv: '8', telefono: '3001234567', cargo: 'Gerente' });
  });

  test.each([
    [{ nombre: 'C' }, /nombre/],
    [{ negocio: '' }, /negocio/],
    [{ email: 'no-es-correo' }, /correo/],
    [{ nit: '9001234567' }, /NIT/],
    [{ consent: false }, /autorizar/],
  ])('rechaza %o', (patch, msg) => {
    expect(() => cleanRequest({ ...ok, ...patch })).toThrow(msg);
  });

  test('bots: campo trampa o envío demasiado rápido -> ok sin guardar', async () => {
    await expect(createDemoRequest({ ...ok, website: 'http://spam' })).resolves.toEqual({ received: true });
    await expect(createDemoRequest({ ...ok, elapsed_ms: 300 })).resolves.toEqual({ received: true });
  });
});
