// backend/src/data/ophthalmic/clinicalTemplates.js
//
// Plantillas de historia clínica del Consultorio oftálmico (Fase 2). Son DATOS
// VERSIONADOS: para cambiar el formato se agrega una versión nueva (no se
// edita la anterior), porque cada registro firmado guarda la clave y la
// versión con la que se diligenció y debe poder mostrarse igual años después.
//
// Campo:
//   key       clave en el contenido (content[key])
//   type      text | textarea | number | select | date | diopter | axis | va
//             diopter: -30 a +30 en pasos de 0,25 · axis: 0 a 180 entero ·
//             va: agudeza visual en texto (20/20, 0,8, CD 1 m, MM, PL, NPL)
//   eyes      true = un valor por ojo: { od, oi }
//   required  obligatorio para firmar (en campos por ojo, ambos ojos)
//   min, max, step, unit, options (select)
//
// Las plantillas son un punto de partida razonable para optometría y
// oftalmología; el contenido clínico definitivo lo valida el profesional
// responsable del consultorio.

const RX_FIELDS = (prefix, label) => ([
  { key: `${prefix}_esfera`, label: `${label}: esfera`, type: 'diopter', eyes: true },
  { key: `${prefix}_cilindro`, label: `${label}: cilindro`, type: 'diopter', eyes: true, min: -15, max: 15 },
  { key: `${prefix}_eje`, label: `${label}: eje`, type: 'axis', eyes: true },
  { key: `${prefix}_adicion`, label: `${label}: adición`, type: 'diopter', eyes: true, min: 0, max: 4 },
]);

const ANAMNESIS = {
  key: 'anamnesis',
  title: 'Anamnesis',
  fields: [
    { key: 'motivo_consulta', label: 'Motivo de consulta', type: 'textarea', required: true },
    { key: 'enfermedad_actual', label: 'Enfermedad actual', type: 'textarea' },
    { key: 'antecedentes_personales', label: 'Antecedentes personales (generales)', type: 'textarea' },
    { key: 'antecedentes_oculares', label: 'Antecedentes oculares', type: 'textarea' },
    { key: 'antecedentes_familiares', label: 'Antecedentes familiares', type: 'textarea' },
    { key: 'medicamentos', label: 'Medicamentos', type: 'text' },
    { key: 'alergias', label: 'Alergias', type: 'text' },
    { key: 'correccion_actual', label: 'Corrección actual', type: 'select', options: ['Ninguna', 'Gafas', 'Lentes de contacto', 'Gafas y lentes de contacto'] },
  ],
};

const AGUDEZA = {
  key: 'agudeza_visual',
  title: 'Agudeza visual',
  fields: [
    { key: 'av_lejos_sc', label: 'Lejos sin corrección', type: 'va', eyes: true, required: true },
    { key: 'av_lejos_cc', label: 'Lejos con corrección', type: 'va', eyes: true },
    { key: 'av_cerca_sc', label: 'Cerca sin corrección', type: 'va', eyes: true },
    { key: 'av_cerca_cc', label: 'Cerca con corrección', type: 'va', eyes: true },
    { key: 'ph', label: 'Agujero estenopeico', type: 'va', eyes: true },
  ],
};

const DIAGNOSTICO = {
  key: 'analisis_plan',
  title: 'Análisis y plan',
  fields: [
    { key: 'analisis', label: 'Análisis', type: 'textarea' },
    { key: 'plan', label: 'Plan de manejo / conducta', type: 'textarea', required: true },
    { key: 'recomendaciones', label: 'Recomendaciones al paciente', type: 'textarea' },
    { key: 'control', label: 'Próximo control', type: 'text' },
  ],
};

const TEMPLATES = [
  {
    key: 'optometria',
    version: 1,
    name: 'Consulta de optometría',
    sections: [
      ANAMNESIS,
      AGUDEZA,
      { key: 'lensometria', title: 'Lensometría (corrección que trae)', fields: RX_FIELDS('lenso', 'Lensometría') },
      {
        key: 'examen_externo',
        title: 'Examen externo y biomicroscopía',
        fields: [
          { key: 'examen_externo', label: 'Examen externo', type: 'textarea', eyes: true },
          { key: 'biomicroscopia', label: 'Biomicroscopía', type: 'textarea', eyes: true },
          { key: 'reflejos_pupilares', label: 'Reflejos pupilares', type: 'text' },
        ],
      },
      {
        key: 'queratometria',
        title: 'Queratometría',
        fields: [
          { key: 'k1', label: 'K1', type: 'number', eyes: true, min: 30, max: 60, step: 0.01, unit: 'D' },
          { key: 'k2', label: 'K2', type: 'number', eyes: true, min: 30, max: 60, step: 0.01, unit: 'D' },
          { key: 'k_eje', label: 'Eje', type: 'axis', eyes: true },
        ],
      },
      { key: 'retinoscopia', title: 'Retinoscopía', fields: RX_FIELDS('retino', 'Retinoscopía').slice(0, 3) },
      {
        key: 'subjetivo',
        title: 'Refracción subjetiva (final)',
        fields: [...RX_FIELDS('subj', 'Subjetivo'), { key: 'subj_av', label: 'Agudeza visual alcanzada', type: 'va', eyes: true }],
      },
      {
        key: 'binocular',
        title: 'Motilidad y visión binocular',
        fields: [
          { key: 'cover_test', label: 'Cover test', type: 'text' },
          { key: 'ducciones_versiones', label: 'Ducciones y versiones', type: 'text' },
          { key: 'ppc', label: 'Punto próximo de convergencia', type: 'text' },
          { key: 'estereopsis', label: 'Estereopsis', type: 'text' },
          { key: 'vision_color', label: 'Visión de color', type: 'text' },
        ],
      },
      {
        key: 'tonometria',
        title: 'Tonometría',
        fields: [
          { key: 'pio', label: 'Presión intraocular', type: 'number', eyes: true, min: 0, max: 80, step: 1, unit: 'mmHg' },
          { key: 'pio_metodo', label: 'Método', type: 'select', options: ['Aire', 'Aplanación (Goldmann)', 'Rebote', 'Digital'] },
        ],
      },
      { key: 'fondo_ojo', title: 'Fondo de ojo', fields: [{ key: 'oftalmoscopia', label: 'Oftalmoscopía', type: 'textarea', eyes: true }] },
      DIAGNOSTICO,
    ],
  },
  {
    key: 'oftalmologia',
    version: 1,
    name: 'Consulta de oftalmología',
    sections: [
      ANAMNESIS,
      AGUDEZA,
      { key: 'refraccion', title: 'Refracción', fields: [...RX_FIELDS('subj', 'Refracción'), { key: 'subj_av', label: 'Agudeza visual alcanzada', type: 'va', eyes: true }] },
      {
        key: 'biomicroscopia',
        title: 'Biomicroscopía',
        fields: [
          { key: 'parpados_anexos', label: 'Párpados y anexos', type: 'textarea', eyes: true },
          { key: 'conjuntiva', label: 'Conjuntiva', type: 'text', eyes: true },
          { key: 'cornea', label: 'Córnea', type: 'text', eyes: true },
          { key: 'camara_anterior', label: 'Cámara anterior', type: 'text', eyes: true },
          { key: 'iris_pupila', label: 'Iris y pupila', type: 'text', eyes: true },
          { key: 'cristalino', label: 'Cristalino', type: 'text', eyes: true },
        ],
      },
      {
        key: 'tonometria',
        title: 'Tonometría y gonioscopía',
        fields: [
          { key: 'pio', label: 'Presión intraocular', type: 'number', eyes: true, min: 0, max: 80, step: 1, unit: 'mmHg' },
          { key: 'pio_metodo', label: 'Método', type: 'select', options: ['Aplanación (Goldmann)', 'Aire', 'Rebote', 'Digital'] },
          { key: 'gonioscopia', label: 'Gonioscopía', type: 'text', eyes: true },
        ],
      },
      {
        key: 'fondo_ojo',
        title: 'Fondo de ojo',
        fields: [
          { key: 'dilatacion', label: 'Dilatación', type: 'select', options: ['Sin dilatar', 'Dilatado'] },
          { key: 'nervio_optico', label: 'Nervio óptico (excavación)', type: 'text', eyes: true },
          { key: 'macula', label: 'Mácula', type: 'text', eyes: true },
          { key: 'retina_periferica', label: 'Retina periférica y vasos', type: 'textarea', eyes: true },
        ],
      },
      DIAGNOSTICO,
    ],
  },
  // v2 (2026-12-02): exámenes de consultorio de oftalmología. La v1 se
  // conserva para mostrar las atenciones que la usaron.
  {
    key: 'oftalmologia',
    version: 2,
    name: 'Consulta de oftalmología',
    sections: [
      ANAMNESIS,
      AGUDEZA,
      {
        key: 'refraccion',
        title: 'Refracción',
        fields: [
          { key: 'refraccion_tipo', label: 'Tipo de refracción', type: 'select', options: ['Manifiesta', 'Bajo cicloplejía', 'Autorrefractómetro'] },
          ...RX_FIELDS('subj', 'Refracción'),
          { key: 'subj_av', label: 'Agudeza visual alcanzada', type: 'va', eyes: true },
        ],
      },
      {
        key: 'motilidad',
        title: 'Motilidad ocular y alineamiento',
        fields: [
          { key: 'hirschberg', label: 'Hirschberg / Krimsky', type: 'text' },
          { key: 'cover_test', label: 'Cover test', type: 'text' },
          { key: 'ducciones_versiones', label: 'Ducciones y versiones', type: 'text' },
          { key: 'ppc', label: 'Punto próximo de convergencia', type: 'text' },
          { key: 'nistagmo', label: 'Nistagmo', type: 'select', options: ['No', 'Sí'] },
        ],
      },
      {
        key: 'pupilas',
        title: 'Pupilas',
        fields: [
          { key: 'pupila_tamano', label: 'Tamaño', type: 'number', eyes: true, min: 0, max: 10, step: 0.5, unit: 'mm' },
          { key: 'reflejo_fotomotor', label: 'Reflejo fotomotor', type: 'select', eyes: true, options: ['Normal', 'Lento', 'Ausente'] },
          { key: 'reflejo_consensual', label: 'Reflejo consensual', type: 'select', eyes: true, options: ['Normal', 'Lento', 'Ausente'] },
          { key: 'dpar', label: 'Defecto pupilar aferente relativo', type: 'select', options: ['No', 'OD', 'OI'] },
        ],
      },
      {
        key: 'anexos',
        title: 'Párpados, anexos y vía lagrimal',
        fields: [
          { key: 'parpados_anexos', label: 'Párpados y anexos', type: 'textarea', eyes: true },
          { key: 'hertel', label: 'Exoftalmometría (Hertel)', type: 'number', eyes: true, min: 5, max: 35, step: 0.5, unit: 'mm' },
          { key: 'via_lagrimal', label: 'Vía lagrimal', type: 'text', eyes: true },
        ],
      },
      {
        key: 'biomicroscopia',
        title: 'Biomicroscopía (segmento anterior)',
        fields: [
          { key: 'conjuntiva', label: 'Conjuntiva', type: 'text', eyes: true },
          { key: 'cornea', label: 'Córnea', type: 'text', eyes: true },
          { key: 'fluoresceina', label: 'Tinción con fluoresceína', type: 'text', eyes: true },
          { key: 'camara_anterior', label: 'Cámara anterior', type: 'text', eyes: true },
          { key: 'van_herick', label: 'Van Herick (grado 0 a 4)', type: 'number', eyes: true, min: 0, max: 4, step: 1 },
          { key: 'iris_pupila', label: 'Iris y pupila', type: 'text', eyes: true },
          { key: 'cristalino', label: 'Cristalino', type: 'text', eyes: true },
          { key: 'locs', label: 'Clasificación de catarata (LOCS III)', type: 'text', eyes: true },
        ],
      },
      {
        key: 'superficie_ocular',
        title: 'Superficie ocular y película lagrimal',
        fields: [
          { key: 'schirmer', label: 'Schirmer', type: 'number', eyes: true, min: 0, max: 40, step: 1, unit: 'mm/5 min' },
          { key: 'schirmer_tipo', label: 'Tipo de Schirmer', type: 'select', options: ['I (sin anestesia)', 'II (con anestesia)', 'Basal'] },
          { key: 'but', label: 'Tiempo de ruptura lagrimal (BUT)', type: 'number', eyes: true, min: 0, max: 60, step: 1, unit: 's' },
          { key: 'meibomio', label: 'Glándulas de Meibomio', type: 'text', eyes: true },
        ],
      },
      {
        key: 'tonometria',
        title: 'Tonometría, paquimetría y gonioscopía',
        fields: [
          { key: 'pio', label: 'Presión intraocular', type: 'number', eyes: true, min: 0, max: 80, step: 1, unit: 'mmHg' },
          { key: 'pio_metodo', label: 'Método', type: 'select', options: ['Aplanación (Goldmann)', 'Aire', 'Rebote', 'Digital'] },
          { key: 'pio_hora', label: 'Hora de la toma', type: 'text' },
          { key: 'paquimetria', label: 'Paquimetría central', type: 'number', eyes: true, min: 300, max: 800, step: 1, unit: 'µm' },
          { key: 'gonioscopia', label: 'Gonioscopía', type: 'text', eyes: true },
        ],
      },
      {
        key: 'funcion_visual',
        title: 'Función visual',
        fields: [
          { key: 'vision_color', label: 'Visión de color (Ishihara)', type: 'text', eyes: true },
          { key: 'amsler', label: 'Rejilla de Amsler', type: 'select', eyes: true, options: ['Normal', 'Metamorfopsia', 'Escotoma'] },
          { key: 'sensibilidad_contraste', label: 'Sensibilidad al contraste', type: 'text', eyes: true },
          { key: 'estereopsis', label: 'Estereopsis', type: 'text' },
          { key: 'campo_confrontacion', label: 'Campo visual por confrontación', type: 'text', eyes: true },
        ],
      },
      {
        key: 'fondo_ojo',
        title: 'Fondo de ojo (segmento posterior)',
        fields: [
          { key: 'dilatacion', label: 'Dilatación', type: 'select', options: ['Sin dilatar', 'Dilatado'] },
          { key: 'vitreo', label: 'Vítreo', type: 'text', eyes: true },
          { key: 'nervio_optico', label: 'Nervio óptico', type: 'text', eyes: true },
          { key: 'copa_disco', label: 'Relación copa / disco', type: 'number', eyes: true, min: 0, max: 1, step: 0.05 },
          { key: 'macula', label: 'Mácula', type: 'text', eyes: true },
          { key: 'retina_periferica', label: 'Retina periférica y vasos', type: 'textarea', eyes: true },
        ],
      },
      DIAGNOSTICO,
    ],
  },
  {
    key: 'control',
    version: 1,
    name: 'Control',
    sections: [
      {
        key: 'evolucion',
        title: 'Evolución',
        fields: [
          { key: 'motivo_consulta', label: 'Motivo del control', type: 'textarea', required: true },
          { key: 'evolucion', label: 'Evolución desde la última atención', type: 'textarea' },
        ],
      },
      AGUDEZA,
      {
        key: 'hallazgos',
        title: 'Hallazgos',
        fields: [
          { key: 'pio', label: 'Presión intraocular', type: 'number', eyes: true, min: 0, max: 80, step: 1, unit: 'mmHg' },
          { key: 'hallazgos', label: 'Hallazgos del examen', type: 'textarea', eyes: true },
        ],
      },
      DIAGNOSTICO,
    ],
  },
];

// Plantilla por defecto según el tipo de cita (oc_appointments.appointment_type).
const DEFAULT_BY_APPOINTMENT_TYPE = {
  consulta_optometria: 'optometria',
  consulta_oftalmologia: 'oftalmologia',
  control: 'control',
  ayuda_diagnostica: 'control',
  adaptacion_lentes_contacto: 'optometria',
};

const BY_KEY_VERSION = new Map(TEMPLATES.map((t) => [`${t.key}@${t.version}`, t]));

/** Plantilla exacta (para mostrar un registro firmado) o null. */
const getTemplate = (key, version) => BY_KEY_VERSION.get(`${key}@${version}`) || null;

/** Última versión de cada plantilla (para una atención nueva). */
function latestTemplates() {
  const latest = new Map();
  for (const t of TEMPLATES) if (!latest.has(t.key) || latest.get(t.key).version < t.version) latest.set(t.key, t);
  return [...latest.values()];
}
const latestTemplate = (key) => latestTemplates().find((t) => t.key === key) || null;

module.exports = { TEMPLATES, DEFAULT_BY_APPOINTMENT_TYPE, getTemplate, latestTemplates, latestTemplate };
