// Lectura del RUT: conversión de lo leído a los campos del proveedor.
const { mapRutToSupplier, computeNitCheckDigit } = require('../services/suppliers/rutReader.service');

const base = {
  es_rut: true, nit: '900226715', dv: String(computeNitCheckDigit('900226715')), tipo_contribuyente: 'persona_juridica',
  tipo_documento: '31', numero_identificacion: null, primer_apellido: null, segundo_apellido: null, primer_nombre: null,
  otros_nombres: null, razon_social: 'COMERCIALIZADORA EJEMPLO S.A.S.', nombre_comercial: 'EJEMPLO', pais: 'COLOMBIA',
  departamento: 'ANTIOQUIA', departamento_codigo: '05', municipio: 'MEDELLÍN', municipio_codigo: '001',
  direccion: 'CL 10   # 43 - 12', correo: 'Contabilidad@Ejemplo.com', codigo_postal: '050021',
  telefono_1: '6044440000', telefono_2: '3001234567', actividad_principal_ciiu: '4530',
  responsabilidades: ['05', '07', '14', '48', '52'], observaciones: null,
};

describe('rutReader.mapRutToSupplier', () => {
  it('persona jurídica responsable de IVA', () => {
    const { supplier, rut, warnings } = mapRutToSupplier(base);
    expect(warnings).toEqual([]);
    expect(supplier).toMatchObject({
      name: 'COMERCIALIZADORA EJEMPLO S.A.S.', tax_id: '900226715', document_type: '31', person_type: 'juridica',
      tax_regime: 'comun', fiscal_responsibilities: ['R-99-PN'], city_code: '05001', city: 'Medellín', state: 'Antioquia',
      address: 'CL 10 # 43 - 12', email: 'contabilidad@ejemplo.com', phone: '6044440000', mobile: '3001234567', country_code: 'CO',
    });
    expect(rut.ciiu).toBe('4530');
  });

  it('régimen simple, gran contribuyente y autorretenedor', () => {
    const { supplier } = mapRutToSupplier({ ...base, responsabilidades: ['13', '15', '47'] });
    expect(supplier.tax_regime).toBe('simple');
    expect(supplier.fiscal_responsibilities).toEqual(['O-13', 'O-15', 'O-47']);
    expect(supplier.retention_config).toMatchObject({ is_gran_contribuyente: true, is_autoretenedor: true });
  });

  it('persona natural: nombre completo y declarante según la 05', () => {
    const { supplier } = mapRutToSupplier({ ...base, tipo_contribuyente: 'persona_natural', razon_social: null, primer_nombre: 'ANA', otros_nombres: 'MARÍA', primer_apellido: 'PÉREZ', segundo_apellido: 'GÓMEZ', responsabilidades: ['49'] });
    expect(supplier.name).toBe('ANA MARÍA PÉREZ GÓMEZ');
    expect(supplier.person_type).toBe('natural');
    expect(supplier.tax_regime).toBe('no_responsable');
    expect(supplier.retention_config.is_declarante).toBe(false);
  });

  it('avisa si el DV no corresponde al NIT', () => {
    const wrong = String((computeNitCheckDigit('900226715') + 1) % 10);
    expect(mapRutToSupplier({ ...base, dv: wrong }).warnings[0]).toMatch(/dígito de verificación/);
  });
});

// Texto con el formato que entrega el OCR (pdfplumber) para el PDF de la DIAN; datos ficticios.
const { parseRutText } = require('../services/suppliers/rutReader.service');
const RUT_PJ = `2. Concepto 0 1 Inscripción
4. Número de formulario 14100000001
5. Número de Identificación Tributaria (NIT) 6. DV 12. Dirección seccional 14. Buzón electrónico
9 0 1 4 5 6 7 8 9 8 Impuestos de Medellín 1 1
IDENTIFICACIÓN
24. Tipo de contribuyente 25. Tipo de documento 26. Número de Identificación
Persona jurídica 1
Lugar de expedición 28. País 29. Departamento 30. Ciudad/Municipio
31. Primer apellido 32. Segundo apellido 33. Primer nombre 34. Otros nombres
35. Razón social
REPUESTOS ANDINOS DE PRUEBA S.A.S.
36. Nombre comercial 37. Sigla
REPUANDINOS
UBICACIÓN
38. País 39. Departamento 40. Ciudad/Municipio
COLOMBIA 1 6 9 Antioquia 0 5 Envigado 2 6 6
41. Dirección principal
CR 43 A 38 SUR 35
42. Correo electrónico FACTURACION@REPUANDINOS.CO
43. Código postal 0 5 5 4 2 2 44. Teléfono 1 6 0 4 3 3 3 0 0 0 0 45. Teléfono 2 3 1 0 5 5 5 6 6 7 7
CLASIFICACIÓN
46. Código 47. Fecha inicio actividad 48. Código 49. Fecha inicio actividad 50. Código 1 2 51. Código establecimientos
4 5 3 0 2 0 1 5 0 3 0 1 0
Responsabilidades, Calidades y Atributos
1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26
53. Código 0 5 0 7 1 5 4 8
05- Impuesto renta y complementario régimen ordinario
07- Retención en la fuente a título de renta
15 - Autorretenedor
48 - Impuesto sobre las ventas - IVA
Usuarios aduaneros Exportadores

Página 2 de 3 Hoja 2
5. Número de Identificación Tributaria (NIT) 6. DV
9 0 1 4 5 6 7 8 9 8
53. Código 1 3`;

describe('rutReader.parseRutText (texto del OCR)', () => {
  it('persona jurídica: NIT con DV validado, ubicación, contacto, CIIU y responsabilidades', () => {
    const { supplier, rut, warnings } = mapRutToSupplier(parseRutText(RUT_PJ));
    expect(warnings).toEqual([]);
    expect(supplier).toMatchObject({
      name: 'REPUESTOS ANDINOS DE PRUEBA S.A.S.', trade_name: 'REPUANDINOS', tax_id: '901456789', person_type: 'juridica',
      tax_regime: 'comun', fiscal_responsibilities: ['O-15'], city_code: '05266', city: 'Envigado', state: 'Antioquia',
      address: 'CR 43 A 38 SUR 35', email: 'facturacion@repuandinos.co', postal_code: '055422', phone: '6043330000', mobile: '3105556677',
    });
    expect(supplier.retention_config.is_autoretenedor).toBe(true);
    expect(rut).toMatchObject({ dv: '8', ciiu: '4530', responsibilities: ['05', '07', '15', '48'] });
  });

  it('persona natural: tipo y número de documento, nombre en el orden del RUT', () => {
    const txt = RUT_PJ
      .replace('Persona jurídica 1', 'Persona natural o sucesión ilíquida 2 Cédula de Ciudadanía 1 3 1 0 3 6 6 5 4 3 2 1')
      .replace('31. Primer apellido 32. Segundo apellido 33. Primer nombre 34. Otros nombres', '31. Primer apellido 32. Segundo apellido 33. Primer nombre 34. Otros nombres\nPÉREZ GÓMEZ ANA MARÍA')
      .replace('35. Razón social\nREPUESTOS ANDINOS DE PRUEBA S.A.S.\n', '35. Razón social\n');
    const r = parseRutText(txt);
    expect(r).toMatchObject({ tipo_contribuyente: 'persona_natural', tipo_documento: '13', numero_identificacion: '1036654321', razon_social: null });
    expect(mapRutToSupplier(r).supplier).toMatchObject({ name: 'ANA MARÍA PÉREZ GÓMEZ', person_type: 'natural' });
    expect(mapRutToSupplier(r).warnings).toEqual([]);
  });

  it('responsabilidades solo con los pares de dígitos y casillas vacías', () => {
    const txt = RUT_PJ.replace(/05- Impuesto[\s\S]*?48 - Impuesto sobre las ventas - IVA\n/, '').replace('36. Nombre comercial 37. Sigla\nREPUANDINOS\n', '36. Nombre comercial 37. Sigla\n');
    const r = parseRutText(txt);
    expect(r.responsabilidades).toEqual(['05', '07', '15', '48']);
    expect(r.nombre_comercial).toBeNull();
  });

  it('un documento que no es RUT', () => {
    expect(parseRutText('FACTURA DE VENTA No. 123').es_rut).toBe(false);
  });
});

const { mapRutToCustomer, orderPersonName } = require('../services/suppliers/rutReader.service');

describe('rutReader: nombre de persona natural', () => {
  it('reordena apellidos-nombres a nombres-apellidos', () => {
    expect(orderPersonName('PÉREZ GÓMEZ ANA MARÍA')).toEqual({ name: 'ANA MARÍA PÉREZ GÓMEZ', sure: true });
    expect(orderPersonName('PÉREZ ANA')).toEqual({ name: 'ANA PÉREZ', sure: true });
    expect(orderPersonName('PÉREZ GÓMEZ ANA')).toEqual({ name: 'ANA PÉREZ GÓMEZ', sure: false });
    expect(orderPersonName('DE LA TORRE GÓMEZ ANA')).toEqual({ name: 'DE LA TORRE GÓMEZ ANA', sure: false });
  });
});

describe('rutReader.mapRutToCustomer', () => {
  it('empresa agente de retención', () => {
    const { customer } = mapRutToCustomer(parseRutText(RUT_PJ));
    expect(customer).toMatchObject({
      customer_type: 'company', document_type: '31', tax_id: '901456789', full_name: 'REPUESTOS ANDINOS DE PRUEBA S.A.S.',
      business_name: 'REPUESTOS ANDINOS DE PRUEBA S.A.S.', city_code: '05266', email: 'facturacion@repuandinos.co',
      retention_config: { withholding_agent: true, is_exento: false },
    });
  });

  it('persona natural del Régimen Simple: cédula y sin retenciones', () => {
    const txt = RUT_PJ
      .replace('Persona jurídica 1', 'Persona natural o sucesión ilíquida 2 Cédula de Ciudadanía 1 3 1 0 3 6 6 5 4 3 2 1')
      .replace('31. Primer apellido 32. Segundo apellido 33. Primer nombre 34. Otros nombres', '31. Primer apellido 32. Segundo apellido 33. Primer nombre 34. Otros nombres\nPÉREZ GÓMEZ ANA MARÍA')
      .replace('35. Razón social\nREPUESTOS ANDINOS DE PRUEBA S.A.S.\n', '35. Razón social\n')
      .replace('53. Código 0 5 0 7 1 5 4 8', '53. Código 4 7')
      .replace(/05- Impuesto[\s\S]*?48 - Impuesto sobre las ventas - IVA\n/, '47 - Régimen Simple de Tributación - SIM\n');
    const { customer } = mapRutToCustomer(parseRutText(txt));
    expect(customer).toMatchObject({
      customer_type: 'individual', document_type: '13', tax_id: '1036654321', full_name: 'ANA MARÍA PÉREZ GÓMEZ', business_name: '',
      retention_config: { withholding_agent: false, is_exento: false },
    });
  });
});

// RUT escaneado: texto como lo entrega Tesseract (etiquetas con coma, bordes
// como |, NIT pegado y DV mal leído, fila de códigos ilegible). Datos ficticios.
const RUT_SCAN = `DIAN
Formulario del Registro Único Tributario
2. Concepto
2 ] Actualización
5. Número de Identificación Tributaria (NIT) 6. DV | 12. Dirección seccional 14. Buzón electrónico
90145678 9| 4, |tmuestos de Cali Y 5 |
IDENTIFICACIÓN
24, Tipo de contribuyente 25, Tipo de documento 26. Número de Identificacióh,— Y
Persona jurídica 1
Lugar de expedición 28. País 29, Departamento 30. Ciudag/Meñicipio
31. Primer apellido 32. Segundo apellido 33, Primer nombre /7| 34:01:65 nombres
35, Razón social
MOTOS DEL PACÍFICO DE PRUEBA S.A.S.
36. Nombre comercial 37 Sigla:
|
UBICACIÓN
38. País 39, Departamento y C 40. Ciudad/Municipio
COLOMBIA 1 6 9 |Valle del Cauca 7 6 |Cali 001
41. Dirección principal
CR1 23 49 BRR PRUEBA
42. Correo electrónico ventas@motospacifico-prueba.co v Ll
43. Código postal 44, Teléfond 1 3043540 2 2 1|45. Teléfono 2 6023334455
CLASIFICACIÓN
46. Código 47. Fecha inicio actividad 48. Código 49Í Fechá inicio áctididad 50. Código 1 2 51. Código establecimientos
[4.5 4 1J]202 3,0 2,0 4|||3 o 9431202300 1] | | | | 4
Y, \Responsabilidades, Calidades y Atributos
1 2 3 4 5 6 7 8 oN 10 1 «412 1141516781920 222 23 24 25 26
so.cegols [7 |1ol1 als ála alg sje als] | | | | | |
05- Impto. renta y compl. régimen ordinar-. 52.-Facturador-electrónico
07- Retención en la fuente a título de rent 5 -/Informante de Beneficiarios Finales
13- Gran contribuyente
42- Obligado a llevar contabilidad
48 - Impuesto sobre las ventas - IVA,
Usuai Exportadores
Página Hoja 2
90145678 9|4 Impuestos de Cali`;

describe('rutReader.parseRutText (RUT escaneado, Tesseract)', () => {
  it('empresa: etiquetas con coma, NIT con DV calculado, responsabilidades por descripción', () => {
    const r = parseRutText(RUT_SCAN);
    expect(r).toMatchObject({
      tipo_contribuyente: 'persona_juridica', razon_social: 'MOTOS DEL PACÍFICO DE PRUEBA S.A.S.', nombre_completo: null,
      nit: '901456789', actividad_principal_ciiu: '4541', telefono_1: '3043540221', telefono_2: '6023334455',
      departamento_codigo: '76', municipio_codigo: '001', direccion: 'CR1 23 49 BRR PRUEBA', correo: 'ventas@motospacifico-prueba.co',
    });
    expect(r.responsabilidades).toEqual(['05', '07', '13', '42', '48', '52', '55']);
    const { customer, warnings } = mapRutToCustomer(r);
    expect(customer).toMatchObject({
      customer_type: 'company', document_type: '31', tax_id: '901456789', full_name: 'MOTOS DEL PACÍFICO DE PRUEBA S.A.S.',
      city: 'Cali', state: 'Valle del Cauca', city_code: '76001', retention_config: { withholding_agent: true },
    });
    // El DV leído (4) no cuadra: se calcula y se avisa.
    expect(warnings.join(' ')).toMatch(/no se leyó con claridad/);
  });
});

describe('rutReader: perfil tributario marcado desde el RUT', () => {
  const base = { es_rut: true, nit: '901456789', dv: '8', tipo_contribuyente: 'persona_juridica', razon_social: 'EMPRESA S.A.S.' };

  it('proveedor: autorretenedor, gran contribuyente y obligado a facturar; perfil legible', () => {
    const { supplier, rut, warnings } = mapRutToSupplier({ ...base, responsabilidades: ['05', '07', '13', '15', '48', '52'] });
    expect(supplier.retention_config).toMatchObject({ is_gran_contribuyente: true, is_autoretenedor: true });
    expect(supplier.is_obligated_to_invoice).toBe(true);
    expect(rut.profile).toEqual(expect.arrayContaining(['Gran contribuyente', 'Autorretenedor de renta', 'Responsable de IVA', 'Facturador electrónico']));
    expect(warnings).toEqual([]);
  });

  it('proveedor persona natural no responsable de IVA sin la 52: no obligado a facturar (documento soporte)', () => {
    const { supplier, warnings } = mapRutToSupplier({ ...base, tipo_contribuyente: 'persona_natural', razon_social: null, nombre_completo: 'PÉREZ ANA', responsabilidades: ['49'] });
    expect(supplier.is_obligated_to_invoice).toBe(false);
    expect(warnings.join(' ')).toMatch(/documento soporte/);
    // En clientes ese aviso no aplica.
    expect(mapRutToCustomer({ ...base, tipo_contribuyente: 'persona_natural', razon_social: null, nombre_completo: 'PÉREZ ANA', responsabilidades: ['49'] }).warnings).toEqual([]);
  });

  it('proveedor sin responsabilidades leídas: no toca "obligado a facturar"', () => {
    expect(mapRutToSupplier({ ...base, responsabilidades: [] }).supplier).not.toHaveProperty('is_obligated_to_invoice');
  });

  it('cliente: ReteIVA en 0 si practica ReteFuente pero no es agente de ReteIVA', () => {
    expect(mapRutToCustomer({ ...base, responsabilidades: ['05', '07', '48'] }).customer.retention_config)
      .toEqual({ withholding_agent: true, is_exento: false, reteiva_rate: 0 });
    expect(mapRutToCustomer({ ...base, responsabilidades: ['05', '07', '13', '48'] }).customer.retention_config)
      .toEqual({ withholding_agent: true, is_exento: false });
  });
});

describe('rutReader.mapRutToTenantProfile (RUT de la propia empresa)', () => {
  const { mapRutToTenantProfile } = require('../services/suppliers/rutReader.service');
  const base = { es_rut: true, nit: '901456789', dv: '8', tipo_contribuyente: 'persona_juridica', razon_social: 'EMPRESA S.A.S.' };

  it('SIMPLE responsable de IVA: régimen simple, IVA sí, no agente de ReteIVA ni autorretenedor', () => {
    const { tax_profile, warnings } = mapRutToTenantProfile({ ...base, responsabilidades: ['42', '47', '48'] }, { tax_id: '901456789' });
    expect(tax_profile).toEqual({
      fiscal_profile: { regime: 'simple', is_iva_responsible: true, is_gran_contribuyente: false, is_agente_reteiva: false },
      taxes_enabled: { '01': true },
      is_autoretenedor: false,
    });
    expect(warnings).toEqual([]);
  });

  it('gran contribuyente autorretenedor con INC', () => {
    const { tax_profile } = mapRutToTenantProfile({ ...base, responsabilidades: ['05', '07', '13', '15', '33', '48'] }, { tax_id: '901456789-8' });
    expect(tax_profile.fiscal_profile).toMatchObject({ regime: 'ordinario', is_gran_contribuyente: true, is_agente_reteiva: true });
    expect(tax_profile.is_autoretenedor).toBe(true);
    expect(tax_profile.taxes_enabled).toEqual({ '01': true, '04': true });
  });

  it('avisa si el RUT es de otro NIT y no cambia nada sin responsabilidades', () => {
    const r = mapRutToTenantProfile({ ...base, responsabilidades: [] }, { tax_id: '900111222' });
    expect(r.tax_profile).toEqual({ fiscal_profile: {}, taxes_enabled: {} });
    expect(r.warnings.join(' ')).toMatch(/NIT 900111222.*RUT correcto/);
    expect(r.warnings.join(' ')).toMatch(/no se cambió/);
  });
});
