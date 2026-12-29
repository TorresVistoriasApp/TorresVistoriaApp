export type BrandChartPoint = {
  brand: string;
  count: number;
};

/** Ranking das marcas: barras de uma cor só, com participação e quantidade escritas. */
export function InspectionsByBrandChart({ data }: { data: BrandChartPoint[] }) {
  const topBrands = data.slice(0, 6);

  if (topBrands.length === 0) {
    return (
      <p className="flex min-h-[220px] items-center justify-center text-sm text-muted-foreground">
        Sem dados ainda
      </p>
    );
  }

  const total = topBrands.reduce((sum, item) => sum + item.count, 0);
  const largest = Math.max(...topBrands.map((item) => item.count), 1);

  return (
    <ul className="ui-grid-hairline rounded-none! border-0! bg-transparent! shadow-none! gap-5!">
      {topBrands.map((item) => (
        <li key={item.brand}>
          <div className="flex items-baseline gap-2 text-sm">
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {item.brand}
            </span>
            <span className="ui-metric font-semibold text-foreground">
              {total > 0 ? Math.round((item.count / total) * 100) : 0}%
            </span>
            <span className="w-10 text-right tabular-nums text-muted-foreground">
              ({item.count})
            </span>
          </div>
          <div className="mt-2 h-2 rounded-r-sm bg-muted" aria-hidden>
            <div
              className="h-full rounded-r-sm bg-primary"
              style={{ width: `${(item.count / largest) * 100}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
