import {test} from 'node:test'
import assert from 'node:assert/strict'
import {videoSource} from '../shared/video-source.js'

test('video sources keep only a single public ID and the Bilibili part', ()=>{
  const youtube = 'https://www.youtube.com/watch?v=Abc_de-1234'
  const expected = {site:'youtube',id:'Abc_de-1234',url:youtube}
  for (const raw of [youtube+'&list=ignore&t=15', 'https://youtu.be/Abc_de-1234?si=ignored',
    'https://m.youtube.com/shorts/Abc_de-1234#ignored','https://youtube.com/embed/Abc_de-1234']) {
    assert.deepEqual(videoSource(raw),expected)
  }
  assert.deepEqual(videoSource('https://m.bilibili.com/video/BV1x12345678?p=3&foo=discarded'), {
    site:'bilibili',id:'BV1x12345678',part:3,url:'https://www.bilibili.com/video/BV1x12345678/?p=3'
  })
  assert.equal(videoSource('https://bilibili.com/video/av123').part,1)
})

test('recognize individual public IDs beyond YouTube and Bilibili while stripping query data',()=>{
  for(const [site,url] of [
    ['vimeo','https://player.vimeo.com/video/12345678'],['twitter','https://x.com/sample/status/1234567890'],
    ['instagram','https://www.instagram.com/reel/ABC_def/'],['dailymotion','https://dai.ly/x123456'],
    ['douyin','https://www.douyin.com/video/1234567890123456789'],['tiktok','https://www.tiktok.com/@tester/video/1234567890'],
    ['twitch','https://www.twitch.tv/sample/clip/Clip1234']
  ]){
    const source=videoSource(url+'?token=not-public#fragment')
    assert.equal(source.site,site)
    assert.doesNotMatch(source.url,/[?#]/)
    assert.deepEqual(videoSource(source.url),source)
  }
})

test('reject arbitrary fetch targets, ambiguous playlists and non-web sources', ()=>{
  for(const raw of ['file:///video.mp4','--exec','http://127.0.0.1/a.mp4','https://www.youtube.com.attacker.test/watch?v=Abc_de-1234',
    'https://youtube.com:8443/watch?v=Abc_de-1234','https://u@youtube.com/watch?v=Abc_de-1234',
    'https://youtube.com/watch?v=Abc_de-1234&v=Abc_de-1235','https://www.youtube.com/playlist?list=x',
    'https://youtu.be/abc','https://b23.tv/123','https://bilibili.com/video/av123?p=-1',
    'https://bilibili.com/video/av123?p=1&p=2','https://bilibili.com/bangumi/play/ep123',
    'https://youtube.com/watch?v=Abc_de-1234\n--exec','https://youtube.com/watch?v=Abc_de-1234%2F']) {
    assert.throws(()=>videoSource(raw),{code:'UNSUPPORTED_VIDEO_URL'})
  }
})
