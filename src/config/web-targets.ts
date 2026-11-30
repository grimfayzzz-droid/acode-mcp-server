import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type {
  WebCredentials,
  WebLoginConfig,
  WebRegistrationConfig,
  WebRegistrationProfile,
  WebTargetConfig
} from '../types/index.js';

const TARGET_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

const csrfSchema = z.object({
  tokenField: z.string().trim().min(1).max(100),
  sourcePath: z.string().trim().min(1).max(500).optional(),
  postField: z.string().trim().min(1).max(100).optional()
});

const loginSchema = z.object({
  path: z.string().trim().min(1).max(500),
  contentType: z
    .enum(['application/x-www-form-urlencoded', 'application/json'])
    .default('application/x-www-form-urlencoded'),
  usernameField: z.string().trim().min(1).max(100),
  passwordField: z.string().trim().min(1).max(100),
  extraFields: z.record(z.string().min(1).max(100), z.string().max(500)).default({}),
  successStatuses: z.array(z.number().int().min(100).max(599)).min(1).max(10).default([200, 204]),
  successBodyIncludes: z.string().min(1).max(200).optional(),
  tokenJsonPath: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/, 'Must be a dot path like data.accessToken')
    .optional(),
  csrf: csrfSchema.optional()
});

const credentialsSchema = z.object({
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(500)
});

const tokenJsonPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/, 'Must be a dot path like data.accessToken');

const registrationProfileSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(TARGET_ID_PATTERN),
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(500),
  displayName: z.string().trim().min(1).max(200).optional(),
  extraFields: z.record(z.string().min(1).max(100), z.string().max(500)).default({})
});

const registrationSchema = z.object({
  path: z.string().trim().min(1).max(500),
  contentType: z
    .enum(['application/x-www-form-urlencoded', 'application/json'])
    .default('application/json'),
  usernameField: z.string().trim().min(1).max(100),
  passwordField: z.string().trim().min(1).max(100),
  displayNameField: z.string().trim().min(1).max(100).optional(),
  confirmPasswordField: z.string().trim().min(1).max(100).optional(),
  extraFields: z.record(z.string().min(1).max(100), z.string().max(500)).default({}),
  successStatuses: z.array(z.number().int().min(100).max(599)).min(1).max(10).default([200, 201]),
  successBodyIncludes: z.string().min(1).max(200).optional(),
  tokenJsonPath: tokenJsonPathSchema.optional(),
  emailDomain: z
    .string()
    .trim()
    .max(253)
    .regex(
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/,
      'Must be a valid email domain like example.com'
    )
    .optional(),
  emailPrefix: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, 'Only letters, numbers, dot, underscore, and hyphen are allowed')
    .optional(),
  allowProvidedCredentials: z.boolean().default(false),
  autoLogin: z.boolean().default(true),
  maxAccountsPerDay: z.number().int().min(1).max(10).default(3),
  maxAttemptsPerHour: z.number().int().min(1).max(10).default(5),
  profiles: z.array(registrationProfileSchema).max(10).default([])
});

const targetSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(TARGET_ID_PATTERN),
  name: z.string().trim().min(1).max(100).optional(),
  baseUrl: z.string().trim().min(1).max(500),
  allowedHosts: z.array(z.string().trim().min(1).max(253)).min(1).max(20).optional(),
  allowPrivateNetwork: z.boolean().default(false),
  maxRequestsPerMinute: z.number().int().min(1).max(60).default(20),
  exposurePaths: z.array(z.string().min(1).max(500)).max(32).default([]),
  login: loginSchema.optional(),
  credentials: credentialsSchema.optional(),
  registration: registrationSchema.optional()
});

const targetsFileSchema = z.object({
  version: z.literal(1).optional(),
  targets: z.array(targetSchema).max(20)
});

type Issue = { path: string; message: string };

/**
 * Resolves the configured web targets file. When no explicit path is given,
 * `./.mcp-web-targets.json` is auto-detected if present.
 */
export function resolveWebTargetsFile(configuredPath?: string): { path?: string; exists: boolean } {
  if (configuredPath) {
    const targetPath = isAbsolute(configuredPath) ? configuredPath : resolve(process.cwd(), configuredPath);
    return { path: targetPath, exists: existsSync(targetPath) };
  }

  const defaultPath = resolve(process.cwd(), '.mcp-web-targets.json');
  return existsSync(defaultPath) ? { path: defaultPath, exists: true } : { exists: false };
}

function normalizeHost(rawHost: string): string {
  return rawHost.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
}

function validatePath(rawPath: string): boolean {
  return rawPath.startsWith('/') && !/\s/.test(rawPath) && rawPath.length <= 500;
}

/**
 * Parses and validates the web targets JSON file. Secret values (credentials)
 * are never included in validation error messages.
 */
export function parseWebTargetsFile(
  filePath: string,
  issues: Issue[]
): WebTargetConfig[] {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch {
    issues.push({ path: 'MCP_WEB_TARGETS_FILE', message: 'Web targets file could not be read' });
    return [];
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    issues.push({ path: 'MCP_WEB_TARGETS_FILE', message: 'Web targets file is not valid JSON' });
    return [];
  }

  const parsed = targetsFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const location = issue.path.length > 0 ? issue.path.join('.') : 'targets';
      issues.push({ path: `MCP_WEB_TARGETS_FILE.${location}`, message: issue.message });
    }
    return [];
  }

  const targets: WebTargetConfig[] = [];
  const seenIds = new Set<string>();

  for (const entry of parsed.data.targets) {
    const prefix = `MCP_WEB_TARGETS_FILE.${entry.id}`;

    if (seenIds.has(entry.id)) {
      issues.push({ path: prefix, message: 'Duplicate web target id' });
      continue;
    }

    let base: URL;
    try {
      base = new URL(entry.baseUrl);
    } catch {
      issues.push({ path: `${prefix}.baseUrl`, message: 'Must be an absolute http(s) URL' });
      continue;
    }

    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      issues.push({ path: `${prefix}.baseUrl`, message: 'Only http and https targets are supported' });
      continue;
    }
    if (base.username.length > 0 || base.password.length > 0) {
      issues.push({ path: `${prefix}.baseUrl`, message: 'URLs with embedded credentials are rejected' });
      continue;
    }
    if (base.search.length > 0 || base.hash.length > 0) {
      issues.push({ path: `${prefix}.baseUrl`, message: 'Query strings and fragments are not allowed in baseUrl' });
      continue;
    }

    const baseHost = normalizeHost(base.hostname);
    const hosts = new Set<string>((entry.allowedHosts ?? [baseHost]).map(normalizeHost));
    let hostsValid = true;
    for (const host of hosts) {
      if (host.length === 0 || /[\/?#@\s]/.test(host)) {
        issues.push({ path: `${prefix}.allowedHosts`, message: `Invalid host entry: ${host}` });
        hostsValid = false;
      }
    }
    if (!hostsValid) {
      continue;
    }

    for (const exposurePath of entry.exposurePaths) {
      if (!validatePath(exposurePath)) {
        issues.push({
          path: `${prefix}.exposurePaths`,
          message: `Invalid path (must start with "/" and contain no whitespace): ${exposurePath}`
        });
        hostsValid = false;
      }
    }
    if (!hostsValid) {
      continue;
    }

    let login: WebLoginConfig | undefined;
    let credentials: WebCredentials | undefined = entry.credentials;
    let registration: WebRegistrationConfig | undefined;

    if (entry.login) {
      if (!validatePath(entry.login.path)) {
        issues.push({
          path: `${prefix}.login.path`,
          message: 'Must start with "/" and contain no whitespace'
        });
        continue;
      }
      if (entry.login.csrf?.sourcePath && !validatePath(entry.login.csrf.sourcePath)) {
        issues.push({
          path: `${prefix}.login.csrf.sourcePath`,
          message: 'Must start with "/" and contain no whitespace'
        });
        continue;
      }
      if (entry.login.extraFields && Object.keys(entry.login.extraFields).length > 10) {
        issues.push({ path: `${prefix}.login.extraFields`, message: 'At most 10 extra fields are allowed' });
        continue;
      }
      if (!entry.credentials) {
        issues.push({
          path: `${prefix}.credentials`,
          message: 'Login requires credentials (username and password) in the targets file'
        });
        continue;
      }
      login = {
        path: entry.login.path,
        contentType: entry.login.contentType,
        usernameField: entry.login.usernameField,
        passwordField: entry.login.passwordField,
        extraFields: entry.login.extraFields,
        successStatuses: entry.login.successStatuses,
        ...(entry.login.successBodyIncludes ? { successBodyIncludes: entry.login.successBodyIncludes } : {}),
        ...(entry.login.tokenJsonPath ? { tokenJsonPath: entry.login.tokenJsonPath } : {}),
        ...(entry.login.csrf
          ? {
              csrf: {
                tokenField: entry.login.csrf.tokenField,
                ...(entry.login.csrf.sourcePath ? { sourcePath: entry.login.csrf.sourcePath } : {}),
                ...(entry.login.csrf.postField ? { postField: entry.login.csrf.postField } : {})
              }
            }
          : {})
      };
    } else if (entry.credentials) {
      issues.push({
        path: `${prefix}.credentials`,
        message: 'credentials are only allowed when a login block is defined'
      });
      continue;
    }

    if (entry.registration) {
      const registrationEntry = entry.registration;
      if (!validatePath(registrationEntry.path)) {
        issues.push({
          path: `${prefix}.registration.path`,
          message: 'Must start with "/" and contain no whitespace'
        });
        continue;
      }
      if (Object.keys(registrationEntry.extraFields).length > 10) {
        issues.push({
          path: `${prefix}.registration.extraFields`,
          message: 'At most 10 extra fields are allowed'
        });
        continue;
      }

      const profileIds = new Set<string>();
      let profilesValid = true;
      for (const [profileIndex, profile] of registrationEntry.profiles.entries()) {
        if (profileIds.has(profile.id)) {
          issues.push({
            path: `${prefix}.registration.profiles.${profileIndex}.id`,
            message: `Duplicate registration profile id: ${profile.id}`
          });
          profilesValid = false;
        }
        profileIds.add(profile.id);
        if (Object.keys(profile.extraFields).length > 10) {
          issues.push({
            path: `${prefix}.registration.profiles.${profileIndex}.extraFields`,
            message: 'At most 10 extra fields are allowed'
          });
          profilesValid = false;
        }
      }
      if (!profilesValid) {
        continue;
      }

      const profiles: WebRegistrationProfile[] = registrationEntry.profiles.map((profile) => ({
        id: profile.id,
        username: profile.username,
        password: profile.password,
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        extraFields: profile.extraFields
      }));

      registration = {
        path: registrationEntry.path,
        contentType: registrationEntry.contentType,
        usernameField: registrationEntry.usernameField,
        passwordField: registrationEntry.passwordField,
        ...(registrationEntry.displayNameField
          ? { displayNameField: registrationEntry.displayNameField }
          : {}),
        ...(registrationEntry.confirmPasswordField
          ? { confirmPasswordField: registrationEntry.confirmPasswordField }
          : {}),
        extraFields: registrationEntry.extraFields,
        successStatuses: registrationEntry.successStatuses,
        ...(registrationEntry.successBodyIncludes
          ? { successBodyIncludes: registrationEntry.successBodyIncludes }
          : {}),
        ...(registrationEntry.tokenJsonPath
          ? { tokenJsonPath: registrationEntry.tokenJsonPath }
          : {}),
        ...(registrationEntry.emailDomain ? { emailDomain: registrationEntry.emailDomain } : {}),
        ...(registrationEntry.emailPrefix ? { emailPrefix: registrationEntry.emailPrefix } : {}),
        allowProvidedCredentials: registrationEntry.allowProvidedCredentials,
        autoLogin: registrationEntry.autoLogin,
        maxAccountsPerDay: registrationEntry.maxAccountsPerDay,
        maxAttemptsPerHour: registrationEntry.maxAttemptsPerHour,
        profiles
      };
    }

    seenIds.add(entry.id);
    targets.push({
      id: entry.id,
      ...(entry.name ? { name: entry.name } : {}),
      baseUrl: `${base.origin}${base.pathname.replace(/\/+$/, '')}`,
      allowedHosts: Array.from(hosts),
      allowPrivateNetwork: entry.allowPrivateNetwork,
      maxRequestsPerMinute: entry.maxRequestsPerMinute,
      exposurePaths: entry.exposurePaths,
      ...(login ? { login } : {}),
      ...(credentials ? { credentials } : {}),
      ...(registration ? { registration } : {})
    });
  }

  return targets;
}
