CREATE INDEX threads_queue ON threads (updated)
WHERE json_extract(document,'$.instant.state')='queued';
