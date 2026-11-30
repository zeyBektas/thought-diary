export enum RoleCode {
  ADMIN = 'ADMIN',
  CLIENT = 'CLIENT',
  COUNSELOR = 'COUNSELOR',
  // Role definition only. Seeding never assigns it; see `bootstrap:platform-admin`.
  PLATFORM_ADMIN = 'PLATFORM_ADMIN',
}
