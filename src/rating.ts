import { rateFactor } from "./pattern-stats";

const ACCURACY_EXPONENT = 5;

/** Rating of one play in hundredths, as stored in the database. */
export const calculateRating = (
  accuracy: number,
  difficulty: number,
  rate: number,
) =>
  Math.round(
    100 *
      difficulty *
      Math.pow(accuracy / 100, ACCURACY_EXPONENT) *
      rateFactor(rate),
  );
