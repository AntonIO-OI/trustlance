'use client';

import { useEffect, useState } from 'react';
import { tasksApi } from '../../lib/api/tasks';

interface Stats {
  created: number;
  active: number;
  completed: number;
}

function StatItem({ label, value }: { label: string; value: number }) {
  return (
    <div className="bg-white p-6 rounded-lg shadow-sm border border-gray-100 hover:shadow-md transition">
      <p className="text-3xl font-bold text-black mb-2">{value}</p>
      <p className="text-gray-600">{label}</p>
    </div>
  );
}

export default function ProfileStats({ userId }: { userId: string }) {
  const [stats, setStats] = useState<Stats>({ created: 0, active: 0, completed: 0 });
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!userId) return;
    tasksApi.getMyStats().then((res) => {
      if (res.data) setStats(res.data);
      setIsLoading(false);
    });
  }, [userId]);

  if (isLoading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
        {[1, 2, 3].map((i) => (
          <div key={i} className="animate-pulse h-24 bg-gray-100 rounded-lg" />
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
      <StatItem label="Tasks Created" value={stats.created} />
      <StatItem label="Tasks Taken" value={stats.active} />
      <StatItem label="Tasks Completed" value={stats.completed} />
    </div>
  );
}
