import { OrganizationPermission } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CodePointLength } from '../../../common/validation/code-point-length';

function trim({ value }: { value: unknown }) {
  return typeof value === 'string' ? value.trim() : value;
}

const singleLine = /^[^<>\p{Cc}\u2028\u2029]+$/u;
const webUrlOptions = {
  protocols: ['http', 'https'],
  require_protocol: true,
};

export class CreateOrganizationDto {
  @Transform(trim)
  @IsString()
  @Length(1, 120)
  @Matches(singleLine)
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 2000)
  @Matches(/^(?:[\n\r\t]|[^<>\p{Cc}])+$/u)
  description?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsUrl(webUrlOptions)
  @MaxLength(2048)
  website?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsUrl(webUrlOptions)
  @MaxLength(2048)
  logoUrl?: string | null;
}

export class OrganizationDecisionDto {
  // Validated after trimming: 1-500 Unicode code points (see CodePointLength).
  @Transform(trim)
  @IsString()
  @CodePointLength(1, 500)
  @Matches(singleLine, { message: 'reason must be single-line plain text' })
  reason!: string;
}

export class CreateOrganizationMembershipDto extends OrganizationDecisionDto {
  @IsUUID()
  userId!: string;
}

export class MembershipLifecycleDto extends OrganizationDecisionDto {
  @IsInt()
  @Min(1)
  @Max(2147483647)
  expectedRevision!: number;
}

export class LeaveOrganizationMembershipDto {
  @IsUUID()
  membershipId!: string;

  @IsInt()
  @Min(1)
  @Max(2147483647)
  expectedRevision!: number;
}

export class UpdateOrganizationPermissionDto extends MembershipLifecycleDto {
  @IsEnum(OrganizationPermission)
  permission!: OrganizationPermission;
}
