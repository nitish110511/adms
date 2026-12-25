import { ComponentType, useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, CompanyOption } from "../api";
import { useAuth } from "../context/AuthContext";
import { companyPath, CompanySection, lastCompany, rememberCompany } from "../utils/company";

export interface PageCompany {
  id: string;
  // Null for a manager, who isn't told.
  name: string | null;
}

interface Props {
  section: CompanySection;
  page: ComponentType<{ company: PageCompany }>;
}

// People and attendance belong to a company, so these pages always show
// exactly one. For a super admin the address names it; everyone else has only
// their own, at /people and /attendance.
export default function CompanyPage({ section, page: Page }: Props) {
  const { user } = useAuth();
  const isSuperAdmin = user!.role === "SUPER_ADMIN";
  const isManager = user!.role === "MANAGER";
  const { slug } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const [companies, setCompanies] = useState<CompanyOption[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (isManager) return;
    api.listCompanyOptions().then(
      (r) => setCompanies(r.companies),
      () => setFailed(true)
    );
  }, [isManager]);

  const company = isSuperAdmin ? companies?.find((c) => c.slug === slug) : companies?.[0];
  const opened = isSuperAdmin ? company?.slug : undefined;
  useEffect(() => {
    if (opened) rememberCompany(opened);
  }, [opened]);

  if (isManager) return <Page company={{ id: user!.companyId!, name: null }} />;
  if (failed) return <div className="error-banner">Failed to load the companies</div>;
  if (!companies) return null;

  if (!isSuperAdmin) {
    if (slug) return <Navigate to={`/${section}${search}`} replace />;
    return company ? <Page company={company} /> : null;
  }

  if (!slug) {
    // A link that only knows the company's id, or the menu before any company
    // was opened.
    const id = new URLSearchParams(search).get("companyId");
    const target =
      companies.find((c) => c.id === id) ?? companies.find((c) => c.slug === lastCompany()) ?? companies[0];
    return <Navigate to={target ? companyPath(target.slug, section) : "/companies"} replace />;
  }
  if (!company) {
    return (
      <div>
        <h2>Company not found</h2>
        <p>
          There is no company with the slug <code className="mono">{slug}</code>.{" "}
          <Link to="/companies">See all companies</Link>
        </p>
      </div>
    );
  }

  function open(other: string) {
    // The dates and view stay. A PIN or group is the other company's own.
    const kept = new URLSearchParams(search);
    kept.delete("pin");
    kept.delete("groupId");
    navigate({ pathname: companyPath(other, section), search: kept.toString() });
  }

  return (
    <>
      <nav className="crumbs" aria-label="Company">
        <Link to="/companies">Companies</Link>
        <span aria-hidden>/</span>
        {companies.length === 1 ? (
          <strong>{company.name}</strong>
        ) : (
          <select aria-label="Company" value={company.slug} onChange={(e) => open(e.target.value)}>
            {companies.map((c) => (
              <option key={c.id} value={c.slug}>
                {c.name}
              </option>
            ))}
          </select>
        )}
        <code className="mono">{company.slug}</code>
      </nav>
      <Page key={company.id} company={company} />
    </>
  );
}
