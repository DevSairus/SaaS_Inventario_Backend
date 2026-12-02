// backend/src/data/ophthalmic/opticalTolerances.js
//
// Tolerancias del control de calidad de lentes formulados (Fase 4): cuánto
// puede desviarse lo medido en el lensómetro de lo prescrito. Son DATOS: se
// cambian aquí (o, más adelante, por empresa) sin tocar la lógica.
//
// Base: ANSI Z80.1-2015 (lentes oftálmicos formulados), simplificada. POR
// CONFIRMAR con el profesional responsable (algunas ópticas usan ISO 8980-1/2,
// que es parecida). Las potencias van en dioptrías, el prisma en dioptrías
// prismáticas y la distancia pupilar en milímetros.

const VERSION = 'ANSI Z80.1-2015 simplificada';

/** Esfera (meridiano de mayor potencia): ±0,13 D hasta ±6,50 D; ±2 % por encima. */
const sphere = (power) => (Math.abs(power) <= 6.5 ? 0.13 : Math.abs(power) * 0.02);

/** Cilindro: ±0,13 D hasta 2,00; ±0,15 D hasta 4,50; ±4 % por encima. */
const cylinder = (cyl) => {
  const c = Math.abs(cyl);
  if (c <= 2) return 0.13;
  if (c <= 4.5) return 0.15;
  return c * 0.04;
};

/** Eje (grados), según el cilindro prescrito. Sin cilindro no aplica. */
const axis = (cyl) => {
  const c = Math.abs(cyl);
  if (!c) return null;
  if (c <= 0.25) return 14;
  if (c <= 0.5) return 7;
  if (c <= 0.75) return 5;
  if (c <= 1.5) return 3;
  return 2;
};

const ADDITION = 0.12;       // adición, hasta 4,00 D
const PRISM = 0.33;          // prisma prescrito, en Δ
const PUPILLARY_DISTANCE = 1; // distancia pupilar total, mm (criterio de la óptica)

module.exports = { VERSION, sphere, cylinder, axis, ADDITION, PRISM, PUPILLARY_DISTANCE };
