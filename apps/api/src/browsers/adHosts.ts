// The residential bytes saver's ad and tracker list (config.ts browserProxySaverAds): hostnames
// whose requests a managed-proxy browser of an org with the sub-flag never sends. They resolve to
// an address that never leaves the guest (proxy.ts adHostsCmd writes them to /etc/hosts, which
// Chromium's resolver reads before any DNS query), so the request fails in a few milliseconds and
// no byte crosses the residential exit.
//
// Exact hostnames, not domains: a hosts file has no wildcards. Each one only serves ads, ad
// measurement or analytics beacons, so blocking it changes no page's own content. Never listed:
//
// - anything a sign-in, checkout or bot challenge needs (captchas, bot and fraud detection: a
//   challenge that cannot load its script fails the visitor);
// - tag managers and A/B testing (www.googletagmanager.com, cdn.optimizely.com, assets.adobedtm.com):
//   pages wait on them for their own scripts, consent and content;
// - social sign-in SDKs (connect.facebook.net, platform.twitter.com) and video ad SDKs that players
//   wait on (imasdk.googleapis.com);
// - a site's own first-party telemetry hosts (fls-na.amazon.com, unagi.amazon.com, *.licdn.com);
// - any host a person opens as a page (analytics.google.com, ads.google.com).
//
// A page can tell these requests failed, as it can for any person's ad blocker: that is why this is
// a sub-flag of its own, off unless asked for.
export const AD_HOSTS: readonly string[] = [
  // Google ad serving and ad measurement.
  'pagead2.googlesyndication.com', 'tpc.googlesyndication.com', 'googleads.g.doubleclick.net',
  'securepubads.g.doubleclick.net', 'pubads.g.doubleclick.net', 'ad.doubleclick.net',
  'static.doubleclick.net', 'stats.g.doubleclick.net', 'cm.g.doubleclick.net', 'td.doubleclick.net',
  'adservice.google.com', 'www.googletagservices.com', 'partner.googleadservices.com',
  's0.2mdn.net', 's1.2mdn.net', 'ep1.adtrafficquality.google', 'ep2.adtrafficquality.google',
  'sodar.googlesyndication.com', 'fonts.googleadservices.com',
  // Google Analytics beacons and its script (not the analytics.google.com site).
  'www.google-analytics.com', 'ssl.google-analytics.com', 'region1.google-analytics.com',
  'region1.analytics.google.com',
  // Amazon ads.
  'c.amazon-adsystem.com', 's.amazon-adsystem.com', 'aax.amazon-adsystem.com',
  'aax-us-east.amazon-adsystem.com', 'aax-us-east-retail-direct.amazon-adsystem.com',
  'z-na.amazon-adsystem.com', 'fls-na.amazon-adsystem.com', 'ara.paa-reporting-advertising.amazon',
  'config.aps.amazon-adsystem.com', 'client.aps.amazon-adsystem.com',
  // Microsoft ads and Clarity session recording.
  'bat.bing.com', 'bat.r.msn.com', 'www.clarity.ms', 'c.clarity.ms', 'a.clarity.ms', 'b.clarity.ms',
  // Header bidding and ad exchanges.
  'fastlane.rubiconproject.com', 'prebid-server.rubiconproject.com', 'eus.rubiconproject.com',
  'pixel.rubiconproject.com', 'secure-assets.rubiconproject.com', 'micro.rubiconproject.com',
  'ads.pubmatic.com', 'hbopenbid.pubmatic.com', 'image2.pubmatic.com', 'image4.pubmatic.com',
  'image6.pubmatic.com', 'simage2.pubmatic.com', 'simage4.pubmatic.com', 'openbid.pubmatic.com',
  'ib.adnxs.com', 'acdn.adnxs.com', 'secure.adnxs.com', 'cdn.adnxs.com', 'prebid.adnxs.com',
  'rtb.openx.net', 'u.openx.net', 'us-u.openx.net', 'oa.openx.net', 'eu-u.openx.net',
  'htlb.casalemedia.com', 'dsum-sec.casalemedia.com', 'as-sec.casalemedia.com', 'js-sec.indexww.com',
  'tlx.3lift.com', 'eb2.3lift.com', 'ib.3lift.com', 'btlr.sharethrough.com', 'match.sharethrough.com',
  'ap.lijit.com', 'gslb.lijit.com', 'ads.yieldmo.com', 'contextual.media.net', 'hblg.media.net',
  'bidder.criteo.com', 'static.criteo.net', 'dis.criteo.com', 'gum.criteo.com', 'sslwidget.criteo.com',
  'grid-bidder.criteo.com', 'ced.sascdn.com', 'www8.smartadserver.com', 'prg.smartadserver.com',
  'track.adform.net', 'c1.adform.net', 's2.adform.net', 'adx.adform.net',
  'match.adsrvr.org', 'js.adsrvr.org', 'insight.adsrvr.org', 'direct.adsrvr.org',
  'c.adsco.re', 'x.bidswitch.net', 'cdn.id5-sync.com', 'id5-sync.com', 'diagnostics.id5-sync.com',
  'sync.crwdcntrl.net', 'bcp.crwdcntrl.net', 'tags.crwdcntrl.net',
  'pixel.advertising.com', 'ads.stickyadstv.com', 'ssum-sec.casalemedia.com',
  'onetag-sys.com', 'ads.travelaudience.com', 'cdn.yldbt.com', 'hb.yldbt.com',
  'ads.servenobid.com', 'c.aaxads.com', 'a.teads.tv', 'cdn.teads.tv', 'sync.teads.tv',
  'ad.360yield.com', 'ice.360yield.com', 'exchange.mediavine.com', 'scripts.mediavine.com',
  'ads.adthrive.com', 'cdn.connectad.io', 'gum.criteo.net', 'ads.rubiconproject.com',
  // Data brokers and identity syncs.
  'idsync.rlcdn.com', 'api.rlcdn.com', 'tags.bluekai.com', 'stags.bluekai.com',
  'dpm.demdex.net', 'cm.everesttech.net', 'pixel.tapad.com', 'sync.mathtag.com', 'pixel.mathtag.com',
  'ups.analytics.yahoo.com', 'sp.analytics.yahoo.com', 'analytics.yahoo.com', 'pr-bh.ybp.yahoo.com',
  'cms.quantserve.com', 'pixel.quantserve.com', 'secure.quantserve.com', 'rules.quantcount.com',
  'sb.scorecardresearch.com', 'b.scorecardresearch.com', 'cdn.krxd.net', 'beacon.krxd.net',
  'eq97f.publishers.tremorhub.com', 'token.rubiconproject.com', 'match.prod.bidr.io',
  // Ad verification.
  'z.moatads.com', 'px.moatads.com', 'mb.moatads.com', 'geo.moatads.com', 'yj.moatads.com',
  'cdn.doubleverify.com', 'pub.doubleverify.com', 'tps.doubleverify.com', 'rtb0.doubleverify.com',
  'rtbcdn.doubleverify.com', 'tps30.doubleverify.com',
  'pixel.adsafeprotected.com', 'static.adsafeprotected.com', 'fw.adsafeprotected.com',
  'dt.adsafeprotected.com', 'cdn.adsafeprotected.com',
  // Content-recommendation ad widgets.
  'cdn.taboola.com', 'trc.taboola.com', 'images.taboola.com', 'nr-events.taboola.com',
  'pips.taboola.com', 'trc-events.taboola.com', 'widgets.outbrain.com', 'odb.outbrain.com',
  'log.outbrain.com', 'tcheck.outbrainimg.com', 'amplify.outbrain.com', 'tr.outbrain.com',
  // Ad conversion pixels of social networks (not their sign-in or embed SDKs).
  'analytics.tiktok.com', 'analytics.twitter.com', 'static.ads-twitter.com', 'ads-api.twitter.com',
  'ct.pinterest.com', 'tr.snapchat.com', 'sc-static.net', 'px.ads.linkedin.com',
  'pixel-config.reddit.com', 'alb.reddit.com', 'q.quora.com',
  // Product analytics and session recording beacons.
  'static.hotjar.com', 'script.hotjar.com', 'vars.hotjar.com', 'in.hotjar.com', 'metrics.hotjar.io',
  'edge.fullstory.com', 'rs.fullstory.com', 'cdn.mxpnl.com', 'api-js.mixpanel.com',
  'cdn.amplitude.com', 'api2.amplitude.com', 'cdn.heapanalytics.com', 'heapanalytics.com',
  'js-agent.newrelic.com', 'bam.nr-data.net', 'bam-cell.nr-data.net',
  'browser-intake-datadoghq.com', 'rum.browser-intake-datadoghq.com', 'www.datadoghq-browser-agent.com',
  'cdn.segment.com', 'api.segment.io', 'stats.wp.com', 'pixel.wp.com', 'mc.yandex.ru',
  'cdn.mouseflow.com', 'n2.mouseflow.com', 'cdn.luckyorange.com', 'w1.luckyorange.com',
  'script.crazyegg.com', 'cdn.pdst.fm', 'pixel.byspotify.com', 'tag.clrt.ai',
  'collector.githubapp.com', 'ping.chartbeat.net', 'static.chartbeat.com',
  'cdn.permutive.com', 'api.permutive.com', 'cdn.parsely.com', 'p1.parsely.com',
  // Ad and identity-sync hosts seen on 30 popular pages through the managed US exit (Dev, 2026-12-06,
  // block_ads measurement) that the lines above did not cover.
  'aax-eu.amazon-adsystem.com', 'web.ads.aps.amazon-adsystem.com', 'web-banner.ads.aps.amazon-adsystem.com',
  'usersync.gumgum.com', 'rtb-csync.smartadserver.com', 'csync.smartadserver.com', 'warp.media.net',
  'jsconfig.adsafeprotected.com', 'connectid.analytics.yahoo.com', 'gum.us.criteo.com', 'kds-pixel.kargo.com',
  'crb.kargo.com', 'krk2.kargo.com', 'display.bidder.taboola.com', 'c2.taboola.com', 'match.360yield.com',
  'csync.loopme.me', 'sync-amazon.ads.yieldmo.com', 'spl.zeotap.com', 'vat-bid.adsrvr.org', 'azad.adsrvr.org',
  'd.agkn.com', 'aa.agkn.com', 'fid.agkn.com', 'cdn.indexww.com', 'sync-tm.everesttech.net', 'secure-us.imrworldwide.com',
  'eqt-gc.rendering.sharethrough.com', 'id.rlcdn.com',
];

/** What /etc/hosts gets for one blocked hostname: an IPv4 and an IPv6 address that never leave the guest. */
export const AD_HOSTS_MARK = '# pt-saver-ads';
export const adHostsLines = (hosts: readonly string[] = AD_HOSTS): string[] =>
  hosts.flatMap((h) => [`0.0.0.0 ${h} ${AD_HOSTS_MARK}`, `:: ${h} ${AD_HOSTS_MARK}`]);
