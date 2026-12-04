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
