"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { STATUS_LABEL, STATUS_PIPELINE, statusChartColor, type ApplicationStatus } from "@/lib/status";

export function PipelineChart({ data }: { data: { status: ApplicationStatus; count: number }[] }) {
  const counts = new Map(data.map(({ status, count }) => [status, count]));
  const chartData = [...STATUS_PIPELINE, "NO_INFO" as const].map((stage) => ({
    stage,
    label: STATUS_LABEL[stage],
    count: counts.get(stage) ?? 0,
  }));

  return (
    <div className="h-72 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={chartData} layout="vertical" margin={{ left: 4, right: 18 }}>
          <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#eef2f6" />
          <XAxis type="number" allowDecimals={false} tickLine={false} axisLine={false} fontSize={12} />
          <YAxis
            type="category"
            dataKey="label"
            tickLine={false}
            axisLine={false}
            fontSize={12}
            width={104}
          />
          <Tooltip
            formatter={(value) => [`${value}`, "Applications"]}
            contentStyle={{ borderRadius: 12, border: "1px solid #e2e8f0", fontSize: 12 }}
          />
          <Bar dataKey="count" radius={[0, 6, 6, 0]} barSize={22}>
            {chartData.map((d, i) => (
              <Cell key={d.stage} fill={statusChartColor(d.stage, i)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
