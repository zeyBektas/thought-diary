import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { codePointLength } from '../../../common/validation/code-point-length';
import {
  MembershipLifecycleDto,
  OrganizationDecisionDto,
} from './organization.dto';

// Keep in sync with the frontend reason vectors in
// thought-diary-web/tests/admin-organizations-api.test.ts.
// Woman ZWJ woman ZWJ girl: 5 code points, 1 grapheme cluster.
const family = String.fromCodePoint(0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467);
const reasonVectors: [label: string, input: string, valid: boolean][] = [
  ['empty', '', false],
  ['whitespace only', ' \t\n ', false],
  ['one ASCII character', 'a', true],
  ['500 ASCII characters', 'a'.repeat(500), true],
  ['501 ASCII characters', 'a'.repeat(501), false],
  ['one emoji', '\u{1F600}', true],
  ['500 emoji (1000 UTF-16 units)', '\u{1F600}'.repeat(500), true],
  ['501 emoji', '\u{1F600}'.repeat(501), false],
  ['250 e + combining acute (500 code points)', 'é'.repeat(250), true],
  ['501 code points with combining marks', `${'é'.repeat(250)}e`, false],
  ['100 ZWJ families (500 code points)', family.repeat(100), true],
  ['ZWJ families plus one', `${family.repeat(100)}a`, false],
  ['250 emoji presentation pairs', '☀️'.repeat(250), true],
  ['500 emoji presentation pairs (1000 code points)', '☀️'.repeat(500), false],
  ['inner newline', 'a\nb', false],
  ['NUL', 'a\u0000b', false],
  ['C1 control', 'a\u0085b', false],
  ['line separator', 'a b', false],
  ['paragraph separator', 'a b', false],
  ['angle bracket', 'a<b', false],
  ['surrounding whitespace around 500', `  ${'a'.repeat(500)}\t\n`, true],
  ['surrounding whitespace around 501', `  ${'a'.repeat(501)}  `, false],
  ['surrounding newlines around one character', '\n a \n', true],
];

describe('organization reason validation', () => {
  it.each(reasonVectors)('%s', async (_label, reason, valid) => {
    const dto = plainToInstance(OrganizationDecisionDto, { reason });
    const errors = await validate(dto);
    expect(errors.length === 0).toBe(valid);
    if (valid) expect(dto.reason).toBe(reason.trim());
  });

  it('applies the same rule to membership lifecycle reasons', async () => {
    const dto = plainToInstance(MembershipLifecycleDto, {
      reason: '\u{1F600}'.repeat(500),
      expectedRevision: 1,
    });
    expect(await validate(dto)).toEqual([]);
  });

  it('counts code points, not UTF-16 units or graphemes', () => {
    expect('\u{1F600}'.length).toBe(2);
    expect(codePointLength('\u{1F600}')).toBe(1);
    expect(codePointLength('é')).toBe(2);
    expect(codePointLength(family)).toBe(5);
  });
});
