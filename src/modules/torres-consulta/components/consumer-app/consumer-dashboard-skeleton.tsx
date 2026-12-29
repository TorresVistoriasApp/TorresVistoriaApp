export function ConsumerDashboardSkeleton() {
  return (
    <div className="space-y-8 md:space-y-10" role="status">
      <span className="sr-only">Carregando sua área</span>
      <div className="h-64 rounded-2xl bg-ink sm:h-72" />
      <div className="ui-grid-hairline grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <div key={index} className="h-28 bg-card" />
        ))}
      </div>
      <div className="ui-panel h-72" />
    </div>
  );
}
