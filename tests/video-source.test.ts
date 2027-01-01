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
