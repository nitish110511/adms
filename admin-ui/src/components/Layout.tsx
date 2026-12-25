import { useEffect, useState } from "react";
import { NavLink, Outlet, Navigate, useNavigate, useLocation } from "react-router-dom";
import { SETUP_VIDEO_URL } from "../utils/links";
import { useAuth } from "../context/AuthContext";
import { getVersion } from "../api";
import { companyPath, CompanySection, lastCompany } from "../utils/company";
import { ROLE_LABELS } from "../utils/people";

export default function Layout() {
  const { user, loading, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [version, setVersion] = useState<string | null>(null);

  // Close the off-canvas nav whenever the route changes (e.g. after tapping a link).
  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname]);

  // Public endpoint, fetched once - failure just means no version shows,
  // never worth blocking or erroring the whole layout over.
  useEffect(() => {
    getVersion()
      .then((v) => setVersion(v.version))
      .catch(() => {});
  }, []);

  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.mustChangePassword && location.pathname !== "/change-password") {
    return <Navigate to="/change-password" replace />;
  }
  // The server refuses managers everything else; this only spares them the errors.
  const isManager = user.role === "MANAGER";
  const isSuperAdmin = user.role === "SUPER_ADMIN";
  if (isManager && !["/attendance", "/change-password"].includes(location.pathname)) {
    return <Navigate to="/attendance" replace />;
  }

  // For a super admin, people and attendance are part of a company.
  const slug = /^\/companies\/([^/]+)\//.exec(location.pathname)?.[1] ?? lastCompany();
  const companyLinks = (["people", "attendance"] satisfies CompanySection[]).map((section) => (
    <NavLink
      key={section}
      className={({ isActive }) => [isSuperAdmin && "sub", isActive && "active"].filter(Boolean).join(" ")}
      to={isSuperAdmin && slug ? companyPath(slug, section) : `/${section}`}
    >
      {section === "people" ? "People" : "Attendance"}
    </NavLink>
  ));

  return (
    <div className="app-shell">
      <div className="topbar">
        <button
          type="button"
          className="nav-toggle"
          aria-label={navOpen ? "Close menu" : "Open menu"}
          aria-expanded={navOpen}
          onClick={() => setNavOpen((v) => !v)}
        >
          {navOpen ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          )}
        </button>
        <span className="brand">ADMS Admin</span>
      </div>

      <div className={`sidebar-backdrop ${navOpen ? "open" : ""}`} onClick={() => setNavOpen(false)} />

      <div className="body-row">
        <aside className={`sidebar ${navOpen ? "open" : ""}`}>
          <h1>ADMS Admin</h1>
          <nav>
            {isManager ? (
              <NavLink to="/attendance">Attendance</NavLink>
            ) : (
              <>
                {isSuperAdmin && (
                  <>
                    <NavLink to="/companies" end>
                      Companies
                    </NavLink>
                    {companyLinks}
                  </>
                )}
                <NavLink to="/devices">Devices</NavLink>
                <NavLink to="/unregistered-devices">Unregistered Devices</NavLink>
                {!isSuperAdmin && companyLinks}
                <NavLink to="/punch-records">Punch Records</NavLink>
                <NavLink to="/failed-webhooks">Failed Webhooks</NavLink>
                <NavLink to="/raw-data">Raw Data Dump</NavLink>
                {isSuperAdmin && <NavLink to="/raw-requests">Raw Request Log</NavLink>}
                <NavLink to="/admin-users">Admin Users</NavLink>
                {isSuperAdmin && <NavLink to="/settings">Settings</NavLink>}
              </>
            )}
            <NavLink to="/change-password">Change Password</NavLink>
            {!isManager && (
              <a href={SETUP_VIDEO_URL} target="_blank" rel="noopener noreferrer">
                Setup Demo Video
              </a>
            )}
          </nav>
          <div className="user-info">
            <div>{user.email}</div>
            <div>{ROLE_LABELS[user.role]}</div>
            <a
              href="#"
              onClick={async (e) => {
                e.preventDefault();
                await logout();
                navigate("/login");
              }}
            >
              Log out
            </a>
          </div>
          {version && <div className="app-version">v{version}</div>}
        </aside>
        <main className="main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
