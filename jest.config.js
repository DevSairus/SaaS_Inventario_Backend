// Correr con `npm test`: lleva --experimental-vm-modules, que necesita la firma
// del XML de la DIAN (@dian-kit carga la llave con import() dinámico). Con
// `npx jest` a secas fallan las pruebas que firman facturas
// (invoiceFiscalAndItemCodes.test.js), aunque el código esté bien.
module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.js'],
  clearMocks: true,
};
