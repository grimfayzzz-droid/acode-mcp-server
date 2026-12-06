import { z } from 'zod';

/** One navigation item rendered on a published seeker page. */
export interface SeekerNavItem {
  readonly label: string;
  readonly href: string;
}

/**
 * Presentation config for a shareable seeker page. Every value is plain text
 * (never raw HTML); the renderer escapes it. Links are restricted to http(s),
 * root-relative paths, and fragments so a config cannot inject script URLs.
 */
export interface SeekerSiteConfig {
  readonly pageTitle: string;
  readonly badge: string;
  readonly headline: string;
  readonly subheadline: string;
  readonly body: string;
  readonly buttonLabel: string;
  readonly footer: string;
  readonly accentColor: string;
  readonly theme: 'dark' | 'light';
  readonly logoUrl: string | null;
  readonly nav: readonly SeekerNavItem[];
  readonly showMap: boolean;
  readonly collectDeviceInfo: boolean;
}

export const DEFAULT_SEEKER_SITE: SeekerSiteConfig = {
  pageTitle: 'Bagikan lokasi perangkat',
  badge: 'Lokasi aman · butuh izin',
  headline: 'Bagikan lokasi perangkat',
  subheadline: 'Kalau kamu setuju, klik tombol di bawah dan izinkan browser membagikan lokasi perangkat ini.',
  body: '',
  buttonLabel: 'Kirim sekarang',
  footer: 'Dijalankan lewat MCP Seeker · izin lokasi tetap dikontrol browser',
  accentColor: '#6ee7ff',
  theme: 'dark',
  logoUrl: null,
  nav: [],
  showMap: true,
  collectDeviceInfo: true
};

/** Returns true for links that cannot execute script or escape the site. */
export function isSafeSeekerHref(value: string): boolean {
  const href = value.trim();
  if (href.length === 0 || href.length > 500) return false;
  if (href.startsWith('#')) return true;
  if (href.startsWith('/') && !href.startsWith('//')) return true;
  return /^https?:\/\//i.test(href);
}

export const seekerNavItemSchema = z.object({
  label: z.string().trim().min(1).max(40),
  href: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(isSafeSeekerHref, 'Only http(s), root-relative paths, or #fragments are allowed')
});

const logoUrlSchema = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .max(500)
      .refine(isSafeSeekerHref, 'Only http(s) or root-relative image URLs are allowed')
  ])
  .nullable();

/** Full schema used for validation and to derive partial update schemas. */
export const seekerSiteConfigSchema = z.object({
  pageTitle: z.string().trim().min(1).max(80),
  badge: z.string().trim().max(40),
  headline: z.string().trim().min(1).max(120),
  subheadline: z.string().trim().max(280),
  body: z.string().trim().max(600),
  buttonLabel: z.string().trim().min(1).max(60),
  footer: z.string().trim().max(160),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a 6-digit hex color like #6ee7ff'),
  theme: z.enum(['dark', 'light']),
  logoUrl: logoUrlSchema,
  nav: z.array(seekerNavItemSchema).max(8),
  showMap: z.boolean(),
  collectDeviceInfo: z.boolean()
});

export const seekerSiteUpdateSchema = seekerSiteConfigSchema.partial();

export class SeekerConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(issues.length > 0 ? issues.join('; ') : 'Invalid seeker site configuration');
    this.name = 'SeekerConfigError';
    this.issues = issues;
  }
}

function normalizeLogo(value: string | null): string | null {
  return value && value.length > 0 ? value : null;
}

/**
 * Merges a partial site config over a base. Missing fields keep the base value,
 * which makes the editor and the MCP update tool safe to use incrementally.
 */
export function mergeSeekerSiteConfig(base: SeekerSiteConfig, input: unknown): SeekerSiteConfig {
  const parsed = seekerSiteUpdateSchema.safeParse(input ?? {});
  if (!parsed.success) {
    throw new SeekerConfigError(
      parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : 'site';
        return `${path}: ${issue.message}`;
      })
    );
  }

  const merged: SeekerSiteConfig = {
    ...base,
    ...parsed.data,
    logoUrl: normalizeLogo(parsed.data.logoUrl === undefined ? base.logoUrl : parsed.data.logoUrl),
    nav: (parsed.data.nav ?? base.nav).map((item) => ({ label: item.label, href: item.href }))
  };
  return merged;
}

export function createSeekerSiteConfig(input: unknown): SeekerSiteConfig {
  return mergeSeekerSiteConfig(DEFAULT_SEEKER_SITE, input);
}
