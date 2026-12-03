-- social-videos also holds the Instagram copies of listing photos
-- (ig-crops/<date>-<random>.jpg): a listing photo outside Instagram's feed
-- range (4:5 to 1.91:1) is centre-cropped by the rentcottage-reels build job
-- and uploaded through n8n-data's `ig-image-upload-url` (one single-use signed
-- URL for a path the function chooses). `reel-cleanup` deletes them after two
-- days; Instagram has its own copy by then.
--
-- Only the allowed types change: JPEG is added next to MP4. The size limit,
-- public read and the absence of any insert/update/delete policy (writes only
-- through signed upload URLs minted with the service role) stay as they were.

update storage.buckets
   set allowed_mime_types = array['video/mp4', 'image/jpeg']
 where id = 'social-videos';
