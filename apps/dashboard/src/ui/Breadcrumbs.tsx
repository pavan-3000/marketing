import { Fragment } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { cn } from "./cn";

export interface Crumb {
  label: string;
  /** Omit for the current page. */
  to?: string;
}

export function Breadcrumbs({
  items,
  className,
  collapse = false,
}: {
  items: Crumb[];
  className?: string;
  /** Show only the current page below the lg breakpoint (for tight top bars) — matches PageHeader's lg:flex-row reflow so both header elements widen together. */
  collapse?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <nav aria-label="Breadcrumb" data-ui className={cn("min-w-0 font-sans", className)}>
      <ol className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden whitespace-nowrap text-body-sm">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          return (
            <Fragment key={`${item.label}-${i}`}>
              <li className={cn("min-w-0", last ? "shrink" : "max-w-[40%] shrink-[2]", !last && collapse && "hidden lg:block")}>
                {item.to && !last ? (
                  <Link
                    to={item.to}
                    className="focus-ring block truncate rounded-[4px] text-muted-foreground no-underline hover:text-foreground hover:underline"
                  >
                    {item.label}
                  </Link>
                ) : (
                  <span aria-current={last ? "page" : undefined} className="block truncate font-medium text-foreground">
                    {item.label}
                  </span>
                )}
              </li>
              {last ? null : (
                <li aria-hidden="true" className={cn("shrink-0 text-subtle-foreground", collapse && "hidden lg:block")}>
                  <ChevronRight className="size-3.5" />
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
