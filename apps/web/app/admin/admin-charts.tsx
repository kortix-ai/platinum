// @ts-nocheck — extracted from the htm admin panel.
'use client';
import React from 'react';
import htm from 'htm';
import { ResponsiveContainer, BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, ReferenceLine } from 'recharts';
const html = htm.bind(React.createElement as any) as any;

export const RevenueChart = ({ chart, ct, costLine }) => html`
<${ResponsiveContainer} width="100%" height="100%">
              <${BarChart} data=${chart} margin=${{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <${CartesianGrid} strokeDasharray="3 3" stroke=${ct.grid} vertical=${false} />
                <${XAxis} dataKey="label" tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${{ stroke: ct.grid }} tickLine=${false} />
                <${YAxis} tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} width=${56} tickFormatter=${(v) => '$' + (Number(v) < 1 ? Number(v).toFixed(2) : Number(v).toFixed(0))} />
                <${Tooltip} cursor=${{ fill: ct.cursor }} contentStyle=${{ background: ct.ttBg, border: '1px solid ' + ct.ttBorder, borderRadius: 0, fontSize: 12, boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }} labelStyle=${{ color: ct.ttLabel }} formatter=${(v) => ['$' + Number(v).toFixed(2), 'revenue']} />
                <${ReferenceLine} y=${costLine} ifOverflow="extendDomain" stroke="#dc2626" strokeDasharray="4 4" strokeOpacity=${0.7} />
                <${Bar} dataKey="revenue" fill="#7c3aed" maxBarSize=${44} />
              <//>
            <//>`;

export const InferenceChart = ({ chart, ct, ups, palette }) => html`
<${ResponsiveContainer} width="100%" height="100%">
              <${BarChart} data=${chart} margin=${{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <${CartesianGrid} strokeDasharray="3 3" stroke=${ct.grid} vertical=${false} />
                <${XAxis} dataKey="label" tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${{ stroke: ct.grid }} tickLine=${false} />
                <${YAxis} tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} width=${40} allowDecimals=${false} />
                <${Tooltip} cursor=${{ fill: ct.cursor }} contentStyle=${{ background: ct.ttBg, border: '1px solid ' + ct.ttBorder, borderRadius: 0, fontSize: 12 }} labelStyle=${{ color: ct.ttLabel }} />
                ${ups.map((u, i) => html`<${Bar} key=${u} dataKey=${u} stackId="r" fill=${palette[i % palette.length]} maxBarSize=${44} />`)}
                <${Bar} dataKey="failed" stackId="r" fill="#dc2626" maxBarSize=${44} />
              <//>
            <//>`;

export const LatencyChart = ({ data, avgKey, p99Key, theme, ct, fmtMetricDay, fmtLatency }) => {
  const avgColor = theme === 'light' ? '#18181b' : '#e4e4e7';
  const first = data[0]?.day, last = data[data.length - 1]?.day, mid = data[Math.floor(data.length / 2)]?.day;
  return html`
    <div style=${{ width: '100%', height: 110 }}>
      <${ResponsiveContainer} width="100%" height="100%">
        <${LineChart} data=${data} margin=${{ top: 6, right: 28, left: 0, bottom: 0 }}>
          <${CartesianGrid} stroke=${ct.grid} vertical=${false} />
          <${XAxis} dataKey="day" ticks=${[first, mid, last]} interval=${0} tickFormatter=${fmtMetricDay}
            tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} />
          <${YAxis} tickCount=${3} tickFormatter=${fmtLatency} width=${56}
            tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} />
          <${Tooltip} cursor=${{ stroke: ct.grid }}
            contentStyle=${{ background: ct.ttBg, border: '1px solid ' + ct.ttBorder, borderRadius: 0, fontSize: 12 }}
            labelStyle=${{ color: ct.ttLabel }} labelFormatter=${fmtMetricDay}
            formatter=${(v, name) => [fmtLatency(v), name]} />
          <${Line} type="linear" dataKey=${p99Key} name="p99" stroke="#a8902f" strokeWidth=${1.5} dot=${false} connectNulls isAnimationActive=${false} />
          <${Line} type="linear" dataKey=${avgKey} name="avg" stroke=${avgColor} strokeWidth=${1.5} dot=${false} connectNulls isAnimationActive=${false} />
        <//>
      <//>
    </div>`;
};

// Sold vs used RAM per pool over time (hostUsage.ts): what the hosts have,
// what placement has sold, and what the guests hold resident.
export const UsageChart = ({ data, ct, theme, fmtTs }) => {
  const used = theme === 'light' ? '#18181b' : '#e4e4e7';
  return html`
    <div style=${{ width: '100%', height: 160 }}>
      <${ResponsiveContainer} width="100%" height="100%">
        <${LineChart} data=${data} margin=${{ top: 6, right: 16, left: 0, bottom: 0 }}>
          <${CartesianGrid} stroke=${ct.grid} vertical=${false} />
          <${XAxis} dataKey="ts" tickFormatter=${fmtTs} minTickGap=${48}
            tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} />
          <${YAxis} tickCount=${4} tickFormatter=${(v) => `${Math.round(v)} GB`} width=${64}
            tick=${{ fontSize: 11, fill: ct.axis }} axisLine=${false} tickLine=${false} />
          <${Tooltip} cursor=${{ stroke: ct.grid }}
            contentStyle=${{ background: ct.ttBg, border: '1px solid ' + ct.ttBorder, borderRadius: 0, fontSize: 12 }}
            labelStyle=${{ color: ct.ttLabel }} labelFormatter=${fmtTs}
            formatter=${(v, name) => [`${Math.round(v).toLocaleString()} GB`, name]} />
          <${Line} type="stepAfter" dataKey="physical" name="physical" stroke=${ct.axis} strokeDasharray="4 4" strokeWidth=${1} dot=${false} isAnimationActive=${false} />
          <${Line} type="linear" dataKey="sold" name="sold" stroke="#a8902f" strokeWidth=${1.5} dot=${false} isAnimationActive=${false} />
          <${Line} type="linear" dataKey="used" name="resident in guests" stroke=${used} strokeWidth=${1.5} dot=${false} isAnimationActive=${false} />
        <//>
      <//>
    </div>`;
};
