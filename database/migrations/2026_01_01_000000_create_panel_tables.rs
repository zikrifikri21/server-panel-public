use laravel::db::AnyTransaction;

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("transfers", |table| {
            table.id();
            table.string("source_host");
            table.string("source_path").length(1024);
            table.string("dest_host");
            table.string("dest_path").length(1024);
            table.string("session").unique();
            table.string("status").default("running");
            table.integer("progress").default(0);
            table.string("detail").length(500).nullable();
            table.integer("exit_code").nullable();
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("activities", |table| {
            table.id();
            table.big_integer("user_id").nullable();
            table.string("host").nullable().index();
            table.string("action");
            table.text("detail").nullable();
            table.integer("status");
            table.timestamp("created_at").use_current().index();
        })
        .await
}
