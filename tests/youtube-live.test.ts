import {describe,it,expect} from 'vitest';
import type {YoutubeObservation, YoutubeTrackedVideo} from '@prisma/client';
import {checkedItems,metadata,dueVideos} from '../lib/youtube/collector';
import {counter,groups,MIN,sampleSummary,seconds,DAY} from '../lib/youtube/observations';
import {analyticsDateRange} from '../lib/youtube/analytics';

describe('counter observations',()=>{
  const now=Date.parse('2026-12-14T20:01:00Z');
  const observation=(m:number,n:string)=>({connectionId:'a',videoId:'b',observedAt:new Date(now-m*MIN),bucket:new Date(now-m*MIN),source:'videos.list',views:counter(n),likes:null,comments:null}) as YoutubeObservation;
  it('distinguishes no baseline, decreases, gaps, true zero and stale data',()=>{
    const samples=[observation(15,'3'),observation(0,'0')];
    const current=sampleSummary(samples,'15m',1,now);
    expect(current.change.views).toBe('-3');
    expect(current.coverage.estimatedMissed).toBe(14);
    expect(current.views).toBe('0');
    expect(sampleSummary(samples,'60m',1,now).change.views).toBeNull();
    expect(sampleSummary(samples,'15m',1,now+10*MIN).state).toBe('stale');
    expect(counter('9007199254740993')?.toString()).toBe('9007199254740993');
    expect(counter('')).toBeNull();
  });
  it('checks ownership, tolerates an omission, splits 51 IDs and matches by ID',()=>{
    const ids=Array.from({length:51},(_,i)=>'id'+i);
    expect(groups(ids).map(v=>v.length)).toEqual([50,1]);
    const items=ids.slice(1,50).reverse().map(id=>({id,snippet:{channelId:'a'}}));
    expect(checkedItems(items,ids.slice(0,50),'a').has('id0')).toBe(false);
    expect(()=>checkedItems(items,ids,'b')).toThrow();
    expect(()=>checkedItems([...items,items[0]],ids)).toThrow();
  });
  it('starts a scheduled upload on observed public release and honors cadence',()=>{
    const fields=metadata({id:'a',status:{privacyStatus:'private',publishAt:new Date(now).toISOString()},snippet:{publishedAt:new Date(now-DAY).toISOString()}},undefined,new Date(now-MIN));
    expect(fields.publishedAt).toBeNull();
    const pub=metadata({id:'a',status:{privacyStatus:'public'},snippet:{publishedAt:new Date(now).toISOString()}},fields as unknown as YoutubeTrackedVideo,new Date(now));
    expect(pub.publishedAt?.getTime()).toBe(now);
    expect(pub.uploadedAt?.getTime()).toBe(now-DAY);
    expect(dueVideos([pub as unknown as YoutubeTrackedVideo],now+MIN,now)).toHaveLength(1);
    expect(dueVideos([fields as unknown as YoutubeTrackedVideo],now,null)).toEqual([]);
    expect(seconds('PT1M2.5S')).toBe(62.5);
    expect(seconds('19.5s')).toBe(19.5);
  });
  it('uses previous Pacific day through daylight savings transitions',()=>{
    expect(analyticsDateRange(7,new Date('2026-11-02T05:01Z')).endDate).toBe('2026-10-31');
    expect(analyticsDateRange(7,new Date('2026-03-09T07:01Z')).endDate).toBe('2026-03-08');
  });
});
