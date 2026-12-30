import { PageSkeleton, Shimmer } from "../components/motion";

export default function Loading() {
  return <PageSkeleton label="Loading workspace">
    <Shimmer className="mb-6 h-8 w-52" />
    <div className="grid gap-3">
      {[0,1,2].map(i => <Shimmer key={i} className="h-20 w-full rounded-xl" />)}
    </div>
  </PageSkeleton>;
}
