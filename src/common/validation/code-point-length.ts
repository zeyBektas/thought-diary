import { ValidateBy, type ValidationOptions } from 'class-validator';

// Counts Unicode code points, not UTF-16 code units (class-validator `Length`)
// and not user-perceived grapheme clusters. An emoji outside the BMP is one
// code point; a combining mark or variation selector is its own code point.
// The frontend counts the same way, on the same trimmed string.
export function codePointLength(value: string) {
  // String iteration yields code points; a lone surrogate counts as one.
  return Array.from(value).length;
}

export function CodePointLength(
  min: number,
  max: number,
  options?: ValidationOptions,
) {
  return ValidateBy(
    {
      name: 'codePointLength',
      constraints: [min, max],
      validator: {
        validate: (value: unknown) => {
          if (typeof value !== 'string') return false;
          const length = codePointLength(value);
          return length >= min && length <= max;
        },
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must be ${min} to ${max} characters`,
      },
    },
    options,
  );
}
