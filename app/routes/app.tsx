import { useEffect, useState, type ComponentProps } from "react";
import {
  Link,
  Outlet,
  useLoaderData,
  useLocation,
  useRouteError,
  type HeadersFunction,
  type LoaderFunctionArgs,
} from "react-router";
import { AppProvider as ShopifyAppProvider } from "@shopify/shopify-app-react-router/react";
import { NavMenu } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider as PolarisAppProvider, Icon } from "@shopify/polaris";
import {
  ClockIcon,
  ConnectIcon,
  CreditCardIcon,
  DataTableIcon,
  EditIcon,
  HomeIcon,
  ImportIcon,
  MagicIcon,
  ProductIcon,
  QuestionCircleIcon,
  SettingsIcon,
} from "@shopify/polaris-icons";
import enTranslations from "@shopify/polaris/locales/en.json";
import prisma from "~/db.server";
import { isShopifyCredentialsConfigured, requireShopContext } from "~/lib/tenant.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const ctx = await requireShopContext(request);
  const productCount = await prisma.productDraft.count({
    where: { shopId: ctx.shop.id },
  });

  return {
    apiKey: isShopifyCredentialsConfigured() ? process.env.SHOPIFY_API_KEY || "" : "",
    shopDomain: ctx.shop.shopDomain,
    planCode: ctx.shop.planCode,
    productCount,
    isLiveShopifyConnected: ctx.isLiveShopifyConnected,
  };
};

const WORKSPACE_NAV = [
  { label: "Overview", to: "/app", icon: HomeIcon },
  { label: "Import Products", to: "/app/import", icon: ImportIcon },
  { label: "All Products", to: "/app/products", icon: ProductIcon, showCount: true },
  { label: "Bulk Editor", to: "/app/bulk-editor", icon: EditIcon },
  { label: "Spreadsheet Manager", to: "/app/spreadsheets", icon: DataTableIcon },
  { label: "AI Product Studio", to: "/app/ai-studio", icon: MagicIcon },
];

const MANAGE_NAV = [
  { label: "Import History", to: "/app/history", icon: ClockIcon },
  { label: "Integrations", to: "/app/integrations", icon: ConnectIcon },
  { label: "Pricing & Usage", to: "/app/pricing", icon: CreditCardIcon },
  { label: "Settings", to: "/app/settings", icon: SettingsIcon },
  { label: "FAQ & Guide", to: "/app/faq", icon: QuestionCircleIcon },
];

function PolarisLink({
  children,
  url = "",
  external,
  ref: _ref,
  ...rest
}: ComponentProps<"a"> & { url?: string; external?: boolean }) {
  if (external || /^(https?:|mailto:|tel:)/i.test(url)) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" {...rest}>
        {children}
      </a>
    );
  }
  return (
    <Link to={url} {...rest}>
      {children}
    </Link>
  );
}

export default function AppLayout() {
  const { apiKey, planCode, productCount, isLiveShopifyConnected } =
    useLoaderData<typeof loader>();
  const location = useLocation();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(isLiveShopifyConnected);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("mm_sidebar_collapsed");
      if (saved === "true") setSidebarCollapsed(true);
      else if (saved === "false") setSidebarCollapsed(false);
    } catch {
      // Ignore storage access restrictions
    }
  }, []);

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("mm_sidebar_collapsed", String(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const isActive = (to: string) => {
    if (to === "/app") return location.pathname === "/app";
    return location.pathname === to || location.pathname.startsWith(`${to}/`);
  };

  const content = (
    <PolarisAppProvider i18n={enTranslations} linkComponent={PolarisLink}>
      {apiKey ? (
        <NavMenu>
          <Link to="/app" rel="home">
            Overview
          </Link>
          {[...WORKSPACE_NAV.slice(1), ...MANAGE_NAV].map((item) => (
            <Link key={item.to} to={item.to}>
              {item.label}
            </Link>
          ))}
        </NavMenu>
      ) : null}

      <div className="mm-shell">
        <aside
          className={`mm-sidebar ${sidebarCollapsed ? "mm-sidebar--collapsed" : ""}`}
          aria-label="Primary navigation"
        >
          <div className="mm-sidebar-head">
            <Link to="/app" className="mm-brand" title="MerchMorph Overview">
              <span className="mm-brand-mark">M</span>
              {!sidebarCollapsed ? (
                <div>
                  <div className="mm-brand-title">MerchMorph</div>
                  <div className="mm-brand-tagline">Import. Transform. Launch.</div>
                </div>
              ) : null}
            </Link>
            {!sidebarCollapsed ? (
              <button
                type="button"
                className="mm-sidebar-toggle"
                onClick={toggleSidebar}
                title="Collapse sidebar to icons"
                aria-label="Collapse sidebar to icons"
              >
                <svg
                  viewBox="0 0 20 20"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12.5 5L7.5 10l5 5" />
                </svg>
              </button>
            ) : null}
          </div>

          {sidebarCollapsed ? (
            <button
              type="button"
              className="mm-sidebar-toggle mm-sidebar-toggle--expand"
              onClick={toggleSidebar}
              title="Expand sidebar"
              aria-label="Expand sidebar"
            >
              <svg
                viewBox="0 0 20 20"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M7.5 5l5 5-5 5" />
              </svg>
            </button>
          ) : null}

          <div className="mm-nav-scroll">
            <div style={sidebarCollapsed ? { width: "100%" } : undefined}>
              {!sidebarCollapsed ? (
                <div className="mm-nav-section-label">Workspace</div>
              ) : null}
              <nav className="mm-nav-list">
                {WORKSPACE_NAV.map((item) => (
                  <Link
                    key={item.to}
                    to={item.to}
                    title={item.label}
                    aria-label={item.label}
                    className="mm-nav-link"
                    data-active={isActive(item.to) ? "true" : "false"}
                  >
                    <span className="mm-nav-link-main">
                      {sidebarCollapsed ? (
                        <span className="mm-nav-icon">
                          <Icon source={item.icon} />
                        </span>
                      ) : (
                        <span>{item.label}</span>
                      )}
                    </span>
                    {item.showCount && !sidebarCollapsed ? (
                      <span className="mm-nav-count">{productCount}</span>
                    ) : null}
                    {item.showCount && sidebarCollapsed && productCount > 0 ? (
                      <span className="mm-nav-dot-badge">
                        {productCount > 99 ? "99+" : productCount}
                      </span>
                    ) : null}
                  </Link>
                ))}
              </nav>
            </div>

            {sidebarCollapsed ? <div className="mm-nav-divider" /> : null}

            <div style={sidebarCollapsed ? { width: "100%" } : undefined}>
              {!sidebarCollapsed ? (
                <div className="mm-nav-section-label">Manage</div>
              ) : null}
              <nav className="mm-nav-list">
                {MANAGE_NAV.map((item) => (
                  <Link
                    key={item.to}
                    to={item.to}
                    title={item.label}
                    aria-label={item.label}
                    className="mm-nav-link"
                    data-active={isActive(item.to) ? "true" : "false"}
                  >
                    <span className="mm-nav-link-main">
                      {sidebarCollapsed ? (
                        <span className="mm-nav-icon">
                          <Icon source={item.icon} />
                        </span>
                      ) : (
                        <span>{item.label}</span>
                      )}
                    </span>
                  </Link>
                ))}
              </nav>
            </div>
          </div>

          {!sidebarCollapsed ? (
            <div className="mm-sidebar-help">
              <span>Need a hand?</span>
              <Link to="/app/faq">View FAQ &amp; guides ↗</Link>
            </div>
          ) : (
            <Link
              to="/app/faq"
              title="FAQ & Guide"
              aria-label="FAQ & Guide"
              className="mm-nav-link"
              data-active={isActive("/app/faq") ? "true" : "false"}
            >
              <span className="mm-nav-icon">
                <Icon source={QuestionCircleIcon} />
              </span>
            </Link>
          )}

          <div
            className="mm-sidebar-footer"
            title={isLiveShopifyConnected ? "Shopify store connected" : "Local preview mode"}
          >
            <span
              className={`mm-status-dot ${isLiveShopifyConnected ? "" : "mm-status-dot--dev"}`}
            />
            {!sidebarCollapsed ? (
              <span>
                {isLiveShopifyConnected ? "Shopify store connected" : "Local preview mode"}
              </span>
            ) : null}
          </div>
        </aside>

        <div className="mm-main">
          <header className="mm-topbar" style={{ justifyContent: "flex-end" }}>
            <div className="mm-topbar-right">
              <Link to="/app/pricing" className="mm-plan-badge" style={{ textDecoration: "none" }}>
                {planCode}
              </Link>
              <Link to="/app/faq" className="mm-topbar-link">
                FAQ &amp; Help ↗
              </Link>
            </div>
          </header>

          <main className="mm-content-wrap">
            <Outlet />
          </main>
        </div>
      </div>
    </PolarisAppProvider>
  );

  if (!apiKey) {
    return content;
  }

  return <ShopifyAppProvider apiKey={apiKey}>{content}</ShopifyAppProvider>;
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
