use std::io::Write;
use std::path::Path;

use mienna_core::archive::cache::ThumbnailCache;
use mienna_core::backup::{export_tachibk_bytes, import_tachibk_bytes};
use mienna_core::db::personal_lists::list_unified_history;
use mienna_core::db::queries::{
    get_work_detail, list_works, patch_folder, pick_random_chapter, FolderPatchRequest,
    RandomPickRequest, ReadStatusFilter, WorksQuery,
};
use mienna_core::db::Database;
use mienna_core::scanner::scan_root;
use mienna_core::sync::{
    merge_sync_changes, DurationBucketSyncRecord, IncomingFolderSync, SyncMergeRequest,
};

fn make_tiny_png(r: u8, g: u8, b: u8) -> Vec<u8> {
    let img = image::RgbImage::from_pixel(4, 6, image::Rgb([r, g, b]));
    let mut buf = Vec::new();
    let dyn_img = image::DynamicImage::ImageRgb8(img);
    dyn_img
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .expect("encode png");
    buf
}

fn write_cbz(path: &Path, pages: &[(&str, Vec<u8>)]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let file = std::fs::File::create(path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    for (name, bytes) in pages {
        zip.start_file(*name, opts).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap();
}

fn build_sample_library(root: &Path) {
    let artist = root.join("SampleArtist");
    std::fs::create_dir_all(&artist).unwrap();

    // 1. 2 层直属单篇 CBZ
    write_cbz(
        &artist.join("OneShot.cbz"),
        &[
            ("0001.png", make_tiny_png(200, 10, 10)),
            ("0002.png", make_tiny_png(210, 20, 20)),
        ],
    );

    // 2. 2 层散图目录
    let loose = artist.join("LooseDir");
    std::fs::create_dir_all(&loose).unwrap();
    std::fs::write(loose.join("0001.png"), make_tiny_png(10, 200, 10)).unwrap();
    std::fs::write(loose.join("0002.png"), make_tiny_png(20, 210, 20)).unwrap();

    // 3. 3 层作品文件夹（含 3 话 CBZ + 自定义 cover.jpg）
    let series = artist.join("MultiEpSeries");
    std::fs::create_dir_all(&series).unwrap();
    write_cbz(
        &series.join("001_第1话.cbz"),
        &[
            ("0001.png", make_tiny_png(10, 10, 200)),
            ("0002.png", make_tiny_png(20, 20, 210)),
        ],
    );
    write_cbz(
        &series.join("002_第2话.cbz"),
        &[
            ("0001.png", make_tiny_png(30, 30, 220)),
            ("0002.png", make_tiny_png(40, 40, 230)),
        ],
    );
    write_cbz(
        &series.join("003_第3话.cbz"),
        &[
            ("0001.png", make_tiny_png(50, 50, 240)),
            ("0002.png", make_tiny_png(60, 60, 250)),
        ],
    );
    std::fs::write(series.join("cover.jpg"), make_tiny_png(250, 200, 50)).unwrap();
}

#[test]
fn three_level_sample_e2e_scan_random_sync_and_tachibk_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let lib_root = tmp.path().join("library");
    build_sample_library(&lib_root);

    let db_a = Database::open(&tmp.path().join("pc_a.db")).unwrap();
    let thumbs_a = ThumbnailCache::new(tmp.path().join("thumbs_a")).unwrap();
    let root_id: i64 = {
        let conn = db_a.get_conn().unwrap();
        conn.execute(
            "INSERT INTO library_roots(name, path, created_at, updated_at) VALUES (?1, ?2, 1000, 1000)",
            rusqlite::params!["sample", lib_root.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.last_insert_rowid()
    };

    // 1) 三层扫描验收
    let report = scan_root(&db_a, root_id).unwrap();
    assert_eq!(report.works_total, 1);
    assert_eq!(report.chapters_total, 5); // 1 OneShot + 1 LooseDir + 3 MultiEpSeries (cover.jpg 不被当成章节)

    let (work_id, folder_id, ep1_id, ep2_id) = {
        let conn = db_a.get_conn().unwrap();
        let works = list_works(&conn, &WorksQuery::default()).unwrap();
        assert_eq!(works.items.len(), 1);
        let w = &works.items[0];
        // 按实际篇目数汇总（与 Mihon Vienna 本地藏库一致）：1 OneShot + 1 LooseDir + 3 MultiEpSeries = 5
        assert_eq!(w.chapter_count, 5);
        let detail = get_work_detail(&conn, w.id).unwrap();
        assert_eq!(detail.folders.len(), 1);
        assert_eq!(detail.chapters.len(), 5);
        let folder = &detail.folders[0];
        assert_eq!(folder.rel_path, "SampleArtist/MultiEpSeries");
        assert_eq!(folder.episode_count, 3);
        let ep1 = detail
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("001_第1话.cbz"))
            .unwrap();
        let ep2 = detail
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("002_第2话.cbz"))
            .unwrap();
        (w.id, folder.id, ep1.id, ep2.id)
    };

    // 2) 编辑文件夹译名 + 标记第 1 话已读 + 验证三段公平随机落最早未读话（ep2）
    {
        let mut conn = db_a.get_conn().unwrap();
        patch_folder(
            &conn,
            folder_id,
            &FolderPatchRequest {
                translated_title: Some("多话测试系列".into()),
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE chapters SET is_read = 1, read_page = 1, last_read_at = 1734567000000 WHERE id = ?1",
            rusqlite::params![ep1_id],
        )
        .unwrap();
        // 把直属单篇也标为已读，这样未读随机池只剩 MultiEpSeries，必然抽中该文件夹并精准落到 ep2
        conn.execute(
            "UPDATE chapters SET is_read = 1 WHERE work_id = ?1 AND folder_rel_path IS NULL",
            rusqlite::params![work_id],
        )
        .unwrap();
        let picked = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                status: ReadStatusFilter::Remaining,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(picked.chapter_id, ep2_id);
    }

    // 3) Sync v2 双向合流验收（模拟手机端发来译名更新与重复 mihon-* 时长桶，确认取 MAX 零膨胀）
    {
        let mut conn = db_a.get_conn().unwrap();
        let sync_req = SyncMergeRequest {
            client_id: "mihon-phone-1".into(),
            device_name: "Pixel Test".into(),
            since: 0,
            works: vec![],
            folders: vec![IncomingFolderSync {
                sync_uid: None,
                rel_path: Some("SampleArtist/MultiEpSeries".into()),
                translated_title: Some("手机同步译名".into()),
                title_updated_at: Some(9_999_999_999_000),
                custom_cover_hash: None,
                cover_source_chapter_rel: Some("SampleArtist/MultiEpSeries/002_第2话.cbz".into()),
                cover_source_page_index: Some(1),
                custom_cover_updated_at: Some(9_999_999_999_000),
                custom_order: Some(2),
                custom_order_updated_at: Some(9_999_999_999_000),
                updated_at: 9_999_999_999_000,
            }],
            chapters: vec![],
            marks: vec![],
            collections: vec![],
            collection_items: vec![],
            durations: vec![
                DurationBucketSyncRecord {
                    chapter_sync_uid: None,
                    rel_path: Some("SampleArtist/MultiEpSeries/001_第1话.cbz".into()),
                    client_id: "mihon-phone-1".into(),
                    duration_ms: 120_000,
                    updated_at: 1734567000000,
                },
                DurationBucketSyncRecord {
                    chapter_sync_uid: None,
                    rel_path: Some("SampleArtist/MultiEpSeries/001_第1话.cbz".into()),
                    client_id: "mihon-backup".into(),
                    duration_ms: 120_000,
                    updated_at: 1734567000000,
                },
            ],
            personal_lists: vec![],
            personal_list_items: vec![],
            ledger_records: vec![],
            random_cooldowns: vec![],
        };
        let resp = merge_sync_changes(&mut conn, &sync_req).unwrap();
        assert_eq!(resp.applied_folders, 1);
        assert!(resp.server_folders.iter().any(|f| {
            f.rel_path == "SampleArtist/MultiEpSeries"
                && f.translated_title.as_deref() == Some("手机同步译名")
                && f.cover_source_page_index == Some(1)
        }));

        // 验证 mihon-* 桶去重（历史/统计取 MAX = 120_000，不膨胀成 240_000）与历史页三层拼显
        let detail_after = get_work_detail(&conn, work_id).unwrap();
        assert_eq!(
            detail_after.folders[0].translated_title.as_deref(),
            Some("手机同步译名")
        );
        let hist = list_unified_history(&conn, None, 50).unwrap();
        let ep1_hist = hist
            .items
            .iter()
            .find(|h| h.chapter.as_ref().map(|c| c.id) == Some(ep1_id))
            .expect("ep1 should appear in unified history");
        assert!(
            ep1_hist.chapter_title.starts_with("手机同步译名 · "),
            "expected folder · episode title, got: {}",
            ep1_hist.chapter_title
        );
        assert_eq!(ep1_hist.read_duration_ms, 120_000);
    }

    // 4) .tachibk（tag 110）导出 → 导入全新 DB 验收 100% 保真
    let tachibk_bytes = {
        let conn = db_a.get_conn().unwrap();
        export_tachibk_bytes(&conn, &thumbs_a).unwrap()
    };
    assert!(tachibk_bytes.len() > 20);
    if let Ok(dump_path) = std::env::var("MIENNA_DUMP_E2E_TACHIBK") {
        std::fs::write(&dump_path, &tachibk_bytes).unwrap();
    }

    let db_b = Database::open(&tmp.path().join("pc_b.db")).unwrap();
    let thumbs_b = ThumbnailCache::new(tmp.path().join("thumbs_b")).unwrap();
    let root_id_b: i64 = {
        let conn = db_b.get_conn().unwrap();
        conn.execute(
            "INSERT INTO library_roots(name, path, created_at, updated_at) VALUES (?1, ?2, 1000, 1000)",
            rusqlite::params!["sample_b", lib_root.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.last_insert_rowid()
    };
    scan_root(&db_b, root_id_b).unwrap();

    let import_report = {
        let mut conn = db_b.get_conn().unwrap();
        import_tachibk_bytes(&mut conn, &thumbs_b, &tachibk_bytes).unwrap()
    };
    assert!(import_report.updated_chapters >= 1);

    {
        let conn = db_b.get_conn().unwrap();
        let works_b = list_works(&conn, &WorksQuery::default()).unwrap();
        let detail_b = get_work_detail(&conn, works_b.items[0].id).unwrap();
        let folder_b = &detail_b.folders[0];
        assert_eq!(folder_b.translated_title.as_deref(), Some("手机同步译名"));
        assert_eq!(folder_b.custom_order, 2);
        let (cov_rel, cov_page): (Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT cover_source_chapter_rel, cover_source_page_index FROM chapter_folders WHERE id = ?1",
                rusqlite::params![folder_b.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            cov_rel.as_deref(),
            Some("SampleArtist/MultiEpSeries/002_第2话.cbz")
        );
        assert_eq!(cov_page, Some(1));
        let ep1_b = detail_b
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("001_第1话.cbz"))
            .unwrap();
        assert!(ep1_b.is_read);
    }
}
