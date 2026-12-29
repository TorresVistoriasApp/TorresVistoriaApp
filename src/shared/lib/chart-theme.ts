/** Paleta e estilos compartilhados dos gráficos Recharts */

/** Espelha os tokens de src/styles/globals.css — não introduzir cor fora do @theme */
export const CHART_COLORS = {
  primary: "#f05a2c",
  neutral: "#16171a",
  neutralMid: "#565a61",
  axis: "#6b6f77",
  grid: "#e2e3e6",
  surface: "#ffffff",
  hover: "#eff0f1",
} as const;

export const chartTooltipStyle = {
  contentStyle: {
    borderRadius: "0.5rem",
    border: `1px solid ${CHART_COLORS.grid}`,
    backgroundColor: CHART_COLORS.surface,
    boxShadow: "0 2px 4px rgb(17 18 20 / 0.05), 0 12px 28px rgb(17 18 20 / 0.1)",
    fontSize: "13px",
    padding: "10px 14px",
  },
  labelStyle: { fontWeight: 600, color: CHART_COLORS.neutral, marginBottom: 4 },
  itemStyle: { color: CHART_COLORS.neutralMid, fontWeight: 500 },
  cursor: { stroke: CHART_COLORS.axis, strokeWidth: 1 },
};

export const chartAxisStyle = {
  tick: { fontSize: 12, fill: CHART_COLORS.axis },
  axisLine: false as const,
  tickLine: false as const,
};

export function formatMonthLabel(month: string) {
  const [year, m] = month.split("-");
  const names = [
    "Jan", "Fev", "Mar", "Abr", "Mai", "Jun",
    "Jul", "Ago", "Set", "Out", "Nov", "Dez",
  ];
  return `${names[Number(m) - 1] ?? m}/${year.slice(2)}`;
}

export function formatMonthRangeLabel(startMonth: string, endMonth: string) {
  const [startYear, startM] = startMonth.split("-");
  const [endYear, endM] = endMonth.split("-");
  const names = [
    "Jan", "Fev", "Mar", "Abr", "Mai", "Jun",
    "Jul", "Ago", "Set", "Out", "Nov", "Dez",
  ];
  const startLabel = names[Number(startM) - 1] ?? startM;
  const endLabel = names[Number(endM) - 1] ?? endM;

  if (startYear === endYear) {
    return `${startLabel} a ${endLabel} de ${startYear}`;
  }

  return `${startLabel}/${startYear.slice(2)} a ${endLabel}/${endYear.slice(2)}`;
}

/** Escala Y com respiro — evita ponto/barra colados no topo com poucos dados */
export function yAxisUpperBound(maxValue: number): number {
  if (maxValue <= 0) return 5;
  if (maxValue <= 3) return maxValue + 1;
  return Math.ceil(maxValue * 1.25);
}

export function yAxisRevenueUpperBound(maxValue: number): number {
  if (maxValue <= 0) return 1000;
  return Math.ceil(maxValue * 1.2);
}
