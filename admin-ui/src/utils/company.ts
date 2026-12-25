// Pages that show one company's data. A super admin opens them under that
// company: /companies/<slug>/people.
export type CompanySection = "people" | "attendance";

export const companyPath = (slug: string, section: CompanySection) => `/companies/${slug}/${section}`;

// The company a super admin looked at last, so the menu leads back to it.
const KEY = "adms.company";

export function lastCompany(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function rememberCompany(slug: string): void {
  try {
    localStorage.setItem(KEY, slug);
  } catch {
    // The menu then starts at the first company. Not worth surfacing.
  }
}
