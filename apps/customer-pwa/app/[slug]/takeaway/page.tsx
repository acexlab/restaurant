'use client';

import { useParams, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { MenuView } from '../menu-view';

function Takeaway() {
  const { slug } = useParams<{ slug: string }>();
  const branch = useSearchParams().get('branch') ?? undefined;
  return <MenuView slug={slug} takeaway branch={branch} />;
}

/** Customer's own takeaway order from the web: pick items, name and phone, pickup time, offer code. */
export default function TakeawayPage() {
  return <Suspense><Takeaway /></Suspense>;
}
