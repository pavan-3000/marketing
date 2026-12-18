import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type ColumnFiltersState,
  type RowSelectionState,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown, Columns3, Search, X } from "lucide-react";
import { Button } from "./Button";
import { Checkbox } from "./Checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./DropdownMenu";
import { EmptyState } from "./EmptyState";
import { ErrorState } from "./ErrorState";
import { Input } from "./Input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { SkeletonTable } from "./Skeleton";
import { cn } from "./cn";
import { useDebouncedValue } from "./useDebouncedValue";

export type { ColumnDef } from "@tanstack/react-table";

export interface DataTableFilter {
  columnId: string;
  label: string;
  options: { label: string; value: string }[];
}

export interface DataTableProps<T> {
  /** Accessible name for the table, e.g. "Leads". */
  label: string;
  columns: ColumnDef<T, unknown>[];
  data: T[];
  getRowId?: (row: T, index: number) => string;
  loading?: boolean;
  /** When set, the table shows an error with Retry instead of rows. */
  error?: string | null;
  onRetry?: () => void;
  /** Shown when the API returned zero rows. */
  empty?: ReactNode;
  searchPlaceholder?: string;
  /** Hide the search box. */
  disableSearch?: boolean;
  filters?: DataTableFilter[];
  enableSelection?: boolean;
  /** Buttons shown when rows are selected. Receives the selected rows. */
  bulkActions?: (selected: T[], clear: () => void) => ReactNode;
  pageSize?: number;
  onRowClick?: (row: T) => void;
  initialColumnVisibility?: VisibilityState;
  className?: string;
}

const ALL = "__all__";

export function DataTable<T>({
  label,
  columns,
  data,
  getRowId,
  loading,
  error,
  onRetry,
  empty,
  searchPlaceholder = "Search…",
  disableSearch,
  filters = [],
  enableSelection,
  bulkActions,
  pageSize = 25,
  onRowClick,
  initialColumnVisibility,
  className,
}: DataTableProps<T>) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(initialColumnVisibility ?? {});
  const [searchInput, setSearchInput] = useState("");
  const globalFilter = useDebouncedValue(searchInput, 250);

  const allColumns = useMemo<ColumnDef<T, unknown>[]>(() => {
    if (!enableSelection) return columns;
    const select: ColumnDef<T, unknown> = {
      id: "__select",
      enableSorting: false,
      enableHiding: false,
      header: ({ table }) => (
        <Checkbox
          aria-label="Select all rows on this page"
          checked={table.getIsAllPageRowsSelected() ? true : table.getIsSomePageRowsSelected() ? "indeterminate" : false}
          onCheckedChange={(v) => table.toggleAllPageRowsSelected(v === true)}
        />
      ),
      cell: ({ row }) => (
        <Checkbox
          aria-label="Select row"
          checked={row.getIsSelected()}
          onCheckedChange={(v) => row.toggleSelected(v === true)}
          onClick={(e) => e.stopPropagation()}
        />
      ),
      size: 40,
    };
    return [select, ...columns];
  }, [columns, enableSelection]);

  const table = useReactTable({
    data,
    columns: allColumns,
    getRowId,
    state: { sorting, columnFilters, rowSelection, columnVisibility, globalFilter },
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    enableRowSelection: !!enableSelection,
    initialState: { pagination: { pageSize } },
  });

  // Back to page 1 whenever search or filters narrow the rows.
  useEffect(() => {
    table.setPageIndex(0);
  }, [globalFilter, columnFilters, table]);

  const selectedRows = table.getSelectedRowModel().rows.map((r) => r.original);
  const filteredCount = table.getFilteredRowModel().rows.length;
  const { pageIndex, pageSize: size } = table.getState().pagination;
  const hidableColumns = table.getAllLeafColumns().filter((c) => c.getCanHide());
  const narrowed = globalFilter.trim() !== "" || columnFilters.length > 0;

  function clearAll() {
    setSearchInput("");
    setColumnFilters([]);
  }

  if (loading) return <SkeletonTable columns={Math.min(allColumns.length, 6)} />;
  if (error) return <ErrorState title={`Couldn't load ${label.toLowerCase()}`} message={error} onRetry={onRetry} />;
  if (data.length === 0) return <>{empty ?? <EmptyState />}</>;

  return (
    <div data-ui className={cn("flex flex-col gap-3 font-sans", className)}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        {disableSearch ? null : (
          <div className="relative min-w-48 flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
            <Input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={`Search ${label.toLowerCase()}`}
              className="pl-8"
            />
          </div>
        )}
        {filters.map((f) => {
          const column = table.getColumn(f.columnId);
          if (!column) return null;
          const current = (column.getFilterValue() as string | undefined) ?? ALL;
          return (
            <Select key={f.columnId} value={current} onValueChange={(v) => column.setFilterValue(v === ALL ? undefined : v)}>
              <SelectTrigger className="w-auto min-w-36" aria-label={`Filter by ${f.label.toLowerCase()}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All {f.label.toLowerCase()}</SelectItem>
                {f.options.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          );
        })}
        {narrowed ? (
          <Button variant="ghost" size="sm" onClick={clearAll}>
            <X aria-hidden="true" />
            Clear
          </Button>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          {hidableColumns.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="sm">
                  <Columns3 aria-hidden="true" />
                  Columns
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Show columns</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {hidableColumns.map((c) => (
                  <DropdownMenuCheckboxItem
                    key={c.id}
                    checked={c.getIsVisible()}
                    onCheckedChange={(v) => c.toggleVisibility(v === true)}
                    onSelect={(e) => e.preventDefault()}
                  >
                    {typeof c.columnDef.header === "string" ? c.columnDef.header : c.id}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      {/* Bulk actions */}
      {enableSelection && selectedRows.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-control border border-primary/40 bg-primary-soft px-3 py-2" role="region" aria-label="Bulk actions">
          <span className="text-body-sm font-medium text-foreground">{selectedRows.length} selected</span>
          <div className="flex flex-wrap gap-2">{bulkActions?.(selectedRows, () => setRowSelection({}))}</div>
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setRowSelection({})}>
            Clear selection
          </Button>
        </div>
      ) : null}

      {/* Table */}
      <div className="max-h-[70vh] overflow-auto rounded-card border border-border bg-surface shadow-card">
        <table className="w-full min-w-[640px] border-collapse text-left text-body">
          <caption className="sr-only">{label}</caption>
          <thead className="sticky top-0 z-10 bg-surface-muted">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const dir = header.column.getIsSorted();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : canSort ? "none" : undefined}
                      className="border-b border-border px-4 py-2.5 text-caption font-semibold tracking-wide whitespace-nowrap text-muted-foreground uppercase"
                      style={header.column.columnDef.size && header.id === "__select" ? { width: header.column.columnDef.size } : undefined}
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="focus-ring -mx-1 inline-flex items-center gap-1 rounded-[4px] px-1 uppercase hover:text-foreground"
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          {dir === "asc" ? (
                            <ArrowUp className="size-3.5" aria-hidden="true" />
                          ) : dir === "desc" ? (
                            <ArrowDown className="size-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronsUpDown className="size-3.5 opacity-60" aria-hidden="true" />
                          )}
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.length === 0 ? (
              <tr>
                <td colSpan={table.getVisibleLeafColumns().length} className="px-4 py-10 text-center text-muted-foreground">
                  No results match your search or filters.{" "}
                  <button type="button" onClick={clearAll} className="focus-ring rounded-[4px] font-medium text-primary-text underline">
                    Clear filters
                  </button>
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => (
                <tr
                  key={row.id}
                  data-state={row.getIsSelected() ? "selected" : undefined}
                  onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                  className={cn(
                    "border-b border-border last:border-b-0 data-[state=selected]:bg-primary-soft",
                    onRowClick && "cursor-pointer hover:bg-surface-muted",
                  )}
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="px-4 py-3 align-middle text-foreground">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-body-sm text-muted-foreground">
        <span aria-live="polite">
          {filteredCount === 0
            ? "0 results"
            : `${pageIndex * size + 1}–${Math.min((pageIndex + 1) * size, filteredCount)} of ${filteredCount}${narrowed ? ` (filtered from ${data.length})` : ""}`}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()} aria-label="Previous page">
            <ChevronLeft aria-hidden="true" />
            Previous
          </Button>
          <span className="tabular-nums">
            Page {table.getPageCount() === 0 ? 0 : pageIndex + 1} of {table.getPageCount()}
          </span>
          <Button variant="secondary" size="sm" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()} aria-label="Next page">
            Next
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}
