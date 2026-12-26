"""Feed without MAL IDs: title recovery checks; local server + Playwright/Edge required.
All network data in this test is intercepted locally.
"""
import base64
import json
from datetime import date
from playwright.sync_api import sync_playwright
PNG=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=')
XML='<myanimelist><anime><series_animedb_id>21</series_animedb_id><series_title>Private title</series_title><my_status>Watching</my_status><my_watched_episodes>2</my_watched_episodes><series_episodes>0</series_episodes></anime></myanimelist>'
titles=['One Piece','Fictional Comet','Fictional Orbit']
year=date.today().year
FEED='BEGIN:VCALENDAR\r\nX-WR-CALDESC:Fiction (MAL updated: January 1\\, 2020)\r\n'+''.join(f'BEGIN:VEVENT\r\nDTSTART:{date.today():%Y%m%d}T120000Z\r\nSUMMARY:{t} - Ep 3\r\nURL:https://english-dubbed.com/calendar/\r\nEND:VEVENT\r\n' for t in titles)+'END:VCALENDAR'
def row(id,title): return {'idMal':id,'startDate':{'year':year},'title':{'romaji':None,'english':title},'synonyms':[]}
with sync_playwright() as p:
    b=p.chromium.launch(channel='msedge',headless=True)
    page=b.new_page(viewport={'width':1440,'height':1800})
    errors=[]; searches=[]; down=[True]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.route('**/anime-dubs.ics',lambda r:r.fulfill(body=FEED,content_type='text/calendar'))
    page.route('https://s4.anilist.co/**',lambda r:r.fulfill(body=PNG,content_type='image/png'))
    page.route('https://api.jikan.moe/**',lambda r:r.fulfill(status=504,body='{}'))
    def anilist(r):
        cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type'}
        if r.request.method=='OPTIONS': r.fulfill(status=204,headers=cors); return
        variables=r.request.post_data_json['variables']
        if 'ids' in variables:
            data={'Page':{'media':[{'idMal':i,'coverImage':{'large':f'https://s4.anilist.co/{i}.png'}} for i in variables['ids']]}}
        else:
            searches.append(sorted(variables.values()))
            if down[0]: r.fulfill(status=503,headers=cors,body='{}'); return
            # Orbit only returns another season, which must be rejected.
            found={'Fictional Comet':[row(999002,'FICTIONAL: Comet')],'Fictional Orbit':[row(999003,'Fictional Orbit Season 2')]}
            data={'r'+k[1:]:{'media':found[v]} for k,v in variables.items()}
        r.fulfill(content_type='application/json',headers=cors,body=json.dumps({'data':data}))
    page.route('https://graphql.anilist.co',anilist)
    card=lambda title:page.locator('.event',has_text=title)
    page.goto('http://localhost:8000/')
    page.wait_for_selector('.event[data-mal-id="21"] .has-poster')
    page.wait_for_timeout(3000)
    assert searches==[['Fictional Comet','Fictional Orbit']], searches
    assert page.evaluate("localStorage.getItem('anidub:title-ids:v1')") is None, 'An outage must not be saved as a miss'
    assert 'Source updated January 1, 2020' in page.locator('#feed-status').inner_text()
    print('PASS: known titles recover without a search; outage leaves no saved misses; source date read')
    down[0]=False
    page.reload()
    page.wait_for_selector('.event[data-mal-id="999002"] .has-poster')
    assert card('Fictional Orbit').get_attribute('data-mal-id') is None
    assert 'Poster unavailable' in card('Fictional Orbit').inner_text()
    assert card('Fictional Comet').locator('h4 a').get_attribute('href')=='https://myanimelist.net/anime/999002'
    before=len(searches)
    page.reload()
    page.wait_for_selector('.event[data-mal-id="999002"] .has-poster')
    page.wait_for_timeout(500)
    assert len(searches)==before, 'Matches and misses are cached'
    page.locator('#retry-posters').click()
    page.wait_for_timeout(3000)
    assert searches[before:]==[['Fictional Orbit']], searches
    print('PASS: exact match accepted, other season rejected, results cached, retry repeats misses only')
    page.locator('#mal-file').set_input_files({'name':'fiction.xml','mimeType':'application/xml','buffer':XML.encode()})
    page.wait_for_function("document.querySelector('#match-status').textContent.includes('1 of your 1 anime')")
    page.locator('[data-filter="watching"]').click()
    assert page.locator('.event').count()==1 and 'One Piece' in page.locator('.event').inner_text()
    assert not any('Private' in t for s in searches for t in s)
    assert not errors, errors
    print('PASS: list matching works on recovered IDs; no private titles sent')
    b.close()
