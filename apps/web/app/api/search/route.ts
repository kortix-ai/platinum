// Built-in Orama search (self-hosted, free — no external service). Indexes the
// merged guides + API-reference tree from lib/source. Powers the sidebar search
// box; without this route the box renders but returns nothing. lib/search-rank
// puts the guide named for the query first (the index alone ranked it 2nd-10th).
import { source } from '@/lib/source';
import { createFromSource } from 'fumadocs-core/search/server';
import { rankedSearchGET } from '@/lib/search-rank';

export const GET = rankedSearchGET(createFromSource(source).GET);
