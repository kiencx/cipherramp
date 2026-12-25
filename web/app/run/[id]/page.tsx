import { notFound } from 'next/navigation';
import { RunPage } from '../../../components/run-page';

export const metadata = { title: 'Run' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f]{32}$/.test(id)) notFound();
  return <RunPage id={id} />;
}
