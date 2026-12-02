// backend/src/data/ophthalmic/tecnovigilancia.js
//
// Plazos de reporte de incidentes adversos con dispositivos médicos
// (lentes oftálmicos, lentes de contacto, soluciones) al Programa Nacional de
// Tecnovigilancia del INVIMA. Base: Resolución 4816 de 2008.
//
// POR CONFIRMAR con el asesor del consultorio (ver el diseño, "Tecnovigilancia"):
//   - quién reporta cuando dispensa el consultorio y fabrica el laboratorio;
//   - el formato y el canal vigentes del INVIMA;
//   - el plazo exacto del reporte periódico de los no serios.
// Son datos, no lógica: se ajustan aquí sin tocar services/ophthalmic.

const VERSION = 'Res. 4816/2008 (simplificada) v1 — por confirmar';

// Serio: muerte, amenaza a la vida, daño permanente u hospitalización, o lo
// pudo haber causado. Se reporta de inmediato: dentro de las 72 horas.
const SERIOUS_HOURS = 72;

// No serio: reporte periódico trimestral. Plazo tomado como los primeros
// días del mes siguiente al trimestre (por confirmar).
const NON_SERIOUS_DAYS_AFTER_QUARTER = 10;

const SEVERITY_LABELS = {
  serio: 'Serio (reporte inmediato, 72 horas)',
  no_serio: 'No serio (reporte trimestral)',
};

/** Fecha límite (YYYY-MM-DD) para reportar al INVIMA, contada desde que se detectó. */
function deadlineFor(severity, detectedAt) {
  const d = new Date(`${detectedAt}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  if (severity === 'serio') {
    d.setUTCDate(d.getUTCDate() + Math.ceil(SERIOUS_HOURS / 24));
    return d.toISOString().slice(0, 10);
  }
  if (severity === 'no_serio') {
    const qEndMonth = Math.floor(d.getUTCMonth() / 3) * 3 + 3; // primer mes del trimestre siguiente
    const end = new Date(Date.UTC(d.getUTCFullYear(), qEndMonth, 1, 12));
    end.setUTCDate(end.getUTCDate() + NON_SERIOUS_DAYS_AFTER_QUARTER - 1);
    return end.toISOString().slice(0, 10);
  }
  return null;
}

module.exports = { VERSION, SERIOUS_HOURS, NON_SERIOUS_DAYS_AFTER_QUARTER, SEVERITY_LABELS, deadlineFor };
