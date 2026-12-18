// Shared horizontal tab strip for a consolidated workspace (Acquisition,
// and future Marketing/Engagement/Sales/etc. phases) whose tabs are real
// routes — each rendered by its own existing page component, independently
// wrapped in its own <Layout secondaryNav={...}>. Using real <Link>
// navigation (not client-side tab state) means browser back/forward, a
// bookmarked tab URL, and refreshing on a tab all just work for free.
import { Link } from "react-router-dom";
import { cn } from "../../ui/cn";

export interface WorkspaceTabItem {
  id: string;
  label: string;
  to: string;
}

export function WorkspaceTabs({ items, activeId }: { items: WorkspaceTabItem[]; activeId: string }) {
  return (
    <div data-ui className="border-b border-border bg-surface px-4 font-sans md:px-6">
      <nav
        aria-label="Workspace tabs"
        className="flex h-10 max-w-full flex-nowrap items-stretch gap-0.5 overflow-x-auto overflow-y-hidden"
      >
        {items.map((item) => (
          <Link
            key={item.id}
            to={item.to}
            data-state={item.id === activeId ? "active" : "inactive"}
            className={cn(
              "focus-ring -mb-px inline-flex h-10 items-center gap-2 border-0 border-b-2 border-solid border-transparent bg-transparent px-2 text-body-sm font-medium whitespace-nowrap text-muted-foreground no-underline transition-colors hover:text-foreground xl:px-3 xl:text-body",
              "data-[state=active]:border-primary data-[state=active]:text-foreground",
            )}
          >
            {item.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
